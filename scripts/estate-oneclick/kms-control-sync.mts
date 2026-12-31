// The operator's connection to the key service's control plane (faithkms ADR-0015), synchronous like the rest of
// kms.mts. In use only when the operator's machine says where it is and holds the operator key:
//   AKCS_CONTROL_URL   https origin of the control listener
//   AKCS_CONTROL_DIR   directory with operator-key.pem (Ed25519, never leaves this machine), control.json
//                      ({ issuer, audience, kid, subject }) and, behind Cloudflare Access, access.json
// Without both, every function of kms.mts works through `az vm run-command` as before.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Control { url: string; dir: string }
export interface ControlAnswer { status: number; json: Record<string, any> }
export type ControlSend = (c: Control, method: 'GET' | 'POST', path: string, body?: unknown) => ControlAnswer;

export function controlOf(env: NodeJS.ProcessEnv = process.env): Control | null {
  const { AKCS_CONTROL_URL: url, AKCS_CONTROL_DIR: dir } = env;
  if (!url && !dir) return null;
  let origin: string | null = null;
  try { const u = new URL(url ?? ''); if (u.protocol === 'https:' && !u.username && !u.search && !u.hash && (u.pathname === '/' || u.pathname === '')) origin = u.origin; } catch { /* below */ }
  if (!origin || !dir || !existsSync(join(dir, 'operator-key.pem')) || !existsSync(join(dir, 'control.json')))
    throw new Error('AKCS_CONTROL_URL must be an https origin and AKCS_CONTROL_DIR must hold operator-key.pem and control.json');
  return { url: origin, dir };
}

const b64 = (x: unknown) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
/** A five-minute operator token, signed here. */
export function operatorToken(c: Control, ttl = 300): string {
  const m = JSON.parse(readFileSync(join(c.dir, 'control.json'), 'utf8')) as { issuer: string; audience: string; kid: string; subject: string };
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: 'EdDSA', typ: 'JWT', kid: m.kid })}.${b64({ iss: m.issuer, aud: m.audience, sub: m.subject, iat: now, nbf: now - 5, exp: now + ttl, jti: randomUUID() })}`;
  return `${input}.${sign(null, Buffer.from(input), createPrivateKey(readFileSync(join(c.dir, 'operator-key.pem')))).toString('base64url')}`;
}

/** The headers of one request. Pure but for the clock and the token. Nothing here is ever on a command line. */
export function controlHeaders(c: Control, body: Buffer | null): Record<string, string> {
  const h: Record<string, string> = { authorization: `Bearer ${operatorToken(c)}`, 'x-akcs-request-id': randomUUID() };
  const access = join(c.dir, 'access.json');
  if (existsSync(access)) {
    const a = JSON.parse(readFileSync(access, 'utf8')) as { clientId: string; clientSecret: string };
    h['cf-access-client-id'] = a.clientId; h['cf-access-client-secret'] = a.clientSecret;
  }
  if (body) { h['content-type'] = 'application/json'; h['x-akcs-timestamp'] = new Date().toISOString(); h['x-akcs-body-sha256'] = createHash('sha256').update(body).digest('base64url'); }
  return h;
}

/** One request, through curl with its whole configuration on standard input: headers and body never reach argv. */
export const controlSend: ControlSend = (c, method, path, body) => {
  if (!/^\/control\/v1\/[a-z0-9/-]+$/.test(path)) throw new Error('not a control path');
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const config = [`url = ${q(c.url + path)}`, `request = ${q(method)}`, ...Object.entries(controlHeaders(c, bytes)).map(([k, v]) => `header = ${q(`${k}: ${v}`)}`),
    ...(bytes ? [`data-raw = ${q(bytes.toString('utf8'))}`] : []), 'silent', 'show-error', 'max-time = 30', 'max-redirs = 0', 'write-out = "\\n%{http_code}"'].join('\n');
  let out: string;
  try { out = execFileSync('curl', ['-K', '-'], { input: config, encoding: 'utf8', maxBuffer: 1 << 22, stdio: ['pipe', 'pipe', 'pipe'] }); } catch { throw new Error('the key service\'s control plane did not answer'); }
  const cut = out.lastIndexOf('\n');
  let json: Record<string, any> = {};
  try { json = JSON.parse(out.slice(0, cut)); } catch { /* an edge's HTML refusal has no JSON */ }
  return { status: Number(out.slice(cut + 1)), json };
};

const code = (a: ControlAnswer) => `HTTP ${a.status} ${String(a.json?.error?.code ?? '').replace(/[^A-Z_]/g, '').slice(0, 40)}`.trim();

/** One tenant as kms.mts's `KmsState` wants it: what `statusProgram` prints on the node, from the control plane. */
export function controlStatus(c: Control, id: string, wanted: readonly string[], send: ControlSend = controlSend) {
  const a = send(c, 'GET', `/control/v1/tenants/${id}`);
  if (a.status !== 200 || a.json.tenantId !== id) throw new Error(`the key service's control plane did not report ${id}: ${code(a)}`);
  const callers = (Array.isArray(a.json.callers) ? a.json.callers : []).filter((x: any) => x?.status === 'ACTIVE');
  const one = (subject: string) => { const m = callers.filter((x: any) => x.subject === subject); return m.length === 1 ? m[0] : null; };
  const runtime = one(`${id}-runtime`);
  return {
    tenant: a.json.exists === true, label: a.json.exists === true ? String(a.json.name) : undefined,
    callers: callers.map((x: any) => String(x.subject)),
    keys: Object.fromEntries((Array.isArray(a.json.keys) ? a.json.keys : []).filter((x: any) => wanted.includes(x?.name)).map((x: any) => [String(x.name), String(x.keyId)])) as Record<string, string>,
    issuerPurposes: (one(`${id}-issuer`)?.signingPurposes ?? null) as string[] | null,
    approverPurposes: (one(`${id}-issuance-approver`)?.signingPurposes ?? null) as string[] | null,
    runtime: runtime ? { callerId: String(runtime.callerId), signingPurposes: (runtime.signingPurposes ?? null) as string[] | null } : null,
  };
}

/** A caller's token, minted by the control plane for a caller the tenant already has. Returned, never printed. */
export function controlMint(c: Control, id: string, subject: string, ttlSecs: number, send: ControlSend = controlSend): string {
  const seen = send(c, 'GET', `/control/v1/tenants/${id}`);
  if (seen.status !== 200 || seen.json.exists !== true) throw new Error(`the key service has no tenant ${id}: ${code(seen)}`);
  const a = send(c, 'POST', '/control/v1/provision', { tenantId: id, name: seen.json.name, tokens: [{ subject, ttlSecs }] });
  const t = a.status === 200 && Array.isArray(a.json.tokens) ? a.json.tokens.find((x: any) => x?.subject === subject)?.token : undefined;
  if (typeof t !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) throw new Error(`the key service returned no token for ${subject}: ${code(a)}`);
  return t;
}

// ── The signer's and the publication step's reads and writes, over the control plane ────────────────────────────────
// The same state the node's `status` scripts print (estate-direct-signing.mts), read from the running service in a
// fraction of a second instead of one `az vm run-command` each; and the same key and callers, made in one request.

const tenantOf = (c: Control, id: string, send: ControlSend) => {
  const a = send(c, 'GET', `/control/v1/tenants/${id}`);
  if (a.status !== 200 || a.json.tenantId !== id) throw new Error(`the key service's control plane did not report ${id}: ${code(a)}`);
  return a.json;
};
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** `parsePublicationKeyState`'s shape: the tenant's status and, per purpose, the ids of the keys under it. */
export function controlPublicationState(c: Control, tenant: string, purposes: readonly string[], send: ControlSend = controlSend) {
  const t = tenantOf(c, tenant, send);
  return { tenant: t.exists === true ? String(t.status) : null,
    keys: Object.fromEntries(purposes.map((p) => [p, list(t.keys).filter((k) => k?.purpose === p).map((k) => String(k.keyId))])) as Record<string, string[]> };
}

/** `parseSignerKmsState`'s shape, for the plan's tenants: their status, the pinned keys' purposes, every caller. */
export function controlSignerState(c: Control, tenants: readonly string[], keyIds: readonly string[], send: ControlSend = controlSend) {
  const out = { tenants: {} as Record<string, string>, keys: {} as Record<string, string>, callers: [] as { tenant: string; subject: string; status: string; operations?: string[]; purposes?: string[]; signing?: string[]; evidence?: boolean }[] };
  for (const id of new Set(tenants)) {
    const t = tenantOf(c, id, send);
    if (t.exists !== true) continue;
    out.tenants[id] = String(t.status);
    for (const k of list(t.keys)) if (keyIds.includes(k?.keyId)) out.keys[String(k.keyId)] = String(k.purpose);
    for (const x of list(t.callers)) out.callers.push({ tenant: id, subject: String(x.subject), status: String(x.status), operations: x.operations, purposes: x.purposes, signing: x.signingPurposes, evidence: x.requireAuthorityEvidence === true });
  }
  return out;
}

/** Makes what is missing of these keys and callers in a tenant that exists, under the label it already has. What
 *  exists with other rights or another purpose is the service's refusal (409), never a change in place. */
export function controlEnsure(c: Control, tenant: string, want: { keys?: { name: string; algorithm: 'SECP256K1' | 'P256'; purpose: string }[]; callers?: { subject: string; name: string; operations: string; purposes: string; audiences: string; protectionLevels: string; signingPurposes: string; requireAuthorityEvidence?: boolean }[] }, send: ControlSend = controlSend) {
  const t = tenantOf(c, tenant, send);
  if (t.exists !== true) throw new Error(`the key service has no tenant ${tenant}`);
  const a = send(c, 'POST', '/control/v1/provision', { tenantId: tenant, name: t.name, keys: want.keys ?? [], callers: want.callers ?? [], tokens: [] });
  if (a.status !== 200) throw new Error(`the key service refused ${tenant}: ${code(a)}`);
}
