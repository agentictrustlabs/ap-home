// An estate's whole key custody in ONE request to the key service's control plane (faithkms ADR-0015).
//
// The operator path (kms.mts) makes the same tenant, callers and keys one `az vm run-command` at a time, each a fresh
// process that unseals behind a temporary NAT gateway: minutes per visit, about an hour per estate. The control plane
// makes them inside the running service in well under a second. The names, purposes and rights asked for here are
// exactly those kms.mts binds, so an estate made either way reads the same afterwards — and the control plane refuses
// (409) anything that exists with different rights, a different purpose or under another request's label.
//
// In use when the operator's machine names the control plane (AKCS_CONTROL_URL, AKCS_CONTROL_DIR; see
// kms-control-sync.mts). Without those the build uses kms.mts's operator path as before.
import { createHash, randomUUID } from 'node:crypto';
import { ESTATE_ISSUER_SUITES, estateIssuerKeyId, estateIssuerKeyName } from '../../apps/shared/src/estate-issuer-names.ts';
import { controlSend, type Control, type ControlSend } from './kms-control-sync.mts';
import { APPROVER_SIGNING_PURPOSES, ISSUER_SIGNING_PURPOSES, issuanceApproverNames, type Kms } from './kms.mts';

const ID = /^[a-z][a-z0-9-]{1,30}$/;
const REQUEST_LABEL = /^estate-[a-f0-9]{32}$/;
const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SIGNER = 'status,key-read,key-public-key,key-sign';
const AUDIENCE = 'urn:mcp:server:person';
const LEVELS = 'CVM_WRAPPED,CVM_DERIVED';

export interface CallerSpec { subject: string; name: string; profile?: string; operations?: string; purposes?: string; audiences?: string; protectionLevels?: string; signingPurposes?: string }
export interface KeySpec { name: string; algorithm: 'SECP256K1' | 'P256'; purpose: string }
export interface ProvisionRequest { tenantId: string; name: string; callers: CallerSpec[]; keys: KeySpec[]; tokens: { subject: string; ttlSecs: number }[] }
export interface Provisioned { keys: Record<string, string>; tokens: Record<string, string>; made: { tenant: boolean; callers: string[]; keys: string[] } }

/**
 * Everything one estate needs of the key service. Pure. `approver`: also key A and its caller (the issuance steps).
 * `tokens`: the callers whose tokens the build is about to install; a token is minted each time it is asked for, so
 * a re-run asks only for those it still lacks.
 */
export function estateProvisionRequest(k: Kms, id: string, label: string, o: { approver?: boolean; tokens?: readonly string[] } = {}): ProvisionRequest {
  if (!ID.test(id)) throw new Error(`"${id}" is not an estate id`);
  // Only a request's own label makes a tenant: a reviewed legacy label names one that exists and never creates.
  if (!REQUEST_LABEL.test(label)) throw new Error('the control plane makes a tenant only under an estate request\'s label');
  const a = issuanceApproverNames(id);
  const callers: CallerSpec[] = [
    { subject: `${id}-vault`, name: `${id} vault`, profile: 'estate-vault' },
    { subject: `${id}-runtime`, name: `${id} agent-runtime`, profile: 'estate-runtime', signingPurposes: k.runtimeSigningPurposes },
    { subject: `${id}-home`, name: `${id} home`, operations: SIGNER, purposes: 'home-gate', audiences: AUDIENCE, protectionLevels: LEVELS, signingPurposes: 'EIP712' },
    { subject: `${id}-issuer`, name: `${id} issuer`, operations: SIGNER, purposes: ESTATE_ISSUER_SUITES.map((s) => estateIssuerKeyId(id, s)).join(','), audiences: AUDIENCE, protectionLevels: LEVELS, signingPurposes: ISSUER_SIGNING_PURPOSES },
    ...(o.approver ? [{ subject: a.subject, name: `${id} issuance approver`, operations: SIGNER, purposes: a.purpose, audiences: AUDIENCE, protectionLevels: LEVELS, signingPurposes: APPROVER_SIGNING_PURPOSES }] : []),
  ];
  const keys: KeySpec[] = [
    ...(['relay', 'interactions-session', 'home-gate'] as const).map((p) => ({ name: `${id}-${p}`, algorithm: 'SECP256K1' as const, purpose: p })),
    ...ESTATE_ISSUER_SUITES.map((s) => ({ name: estateIssuerKeyName(id, s), algorithm: 'P256' as const, purpose: estateIssuerKeyId(id, s) })),
    ...(o.approver ? [{ name: a.key, algorithm: 'SECP256K1' as const, purpose: a.purpose }] : []),
  ];
  const subjects = new Set(callers.map((c) => c.subject));
  const tokens = [...new Set(o.tokens ?? [])].map((subject) => {
    if (!subjects.has(subject)) throw new Error(`"${subject}" is not one of this estate's callers`);
    return { subject, ttlSecs: k.tokenTtlSecs };
  });
  return { tenantId: id, name: label, callers, keys, tokens };
}

/**
 * Sends one provisioning request and checks the answer against it: the same tenant under the same label, every asked
 * key present under its purpose, every asked token returned. A refusal throws with the service's code and never with
 * a token (the operator's or a minted one).
 */
export async function provisionEstate(api: { url: string; operatorToken: string; fetch?: typeof fetch; timeoutMs?: number }, req: ProvisionRequest): Promise<Provisioned> {
  let origin: string;
  try { const u = new URL(api.url); if (u.protocol !== 'https:' || u.username || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw 0; origin = u.origin; } catch { throw new Error('the key service\'s control address is not an https origin'); }
  const body = Buffer.from(JSON.stringify(req));
  const requestId = randomUUID();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), api.timeoutMs ?? 30_000);
  let res: Response;
  try {
    res = await (api.fetch ?? fetch)(`${origin}/control/v1/provision`, {
      method: 'POST', body, signal: ctrl.signal, redirect: 'manual', cache: 'no-store',
      headers: { authorization: `Bearer ${api.operatorToken}`, 'content-type': 'application/json', 'x-akcs-request-id': requestId,
        'x-akcs-timestamp': new Date().toISOString(), 'x-akcs-body-sha256': createHash('sha256').update(body).digest('base64url') },
    });
  } catch (e) {
    throw new Error(`the key service's control plane did not answer (request ${requestId}): ${e instanceof Error ? e.name : 'error'}`);
  } finally { clearTimeout(timer); }
  const json = await res.json().catch(() => ({})) as Record<string, any>;
  if (res.status !== 200) throw new Error(`the key service refused the provisioning: HTTP ${res.status} ${String(json?.error?.code ?? '').replace(/[^A-Z_]/g, '').slice(0, 40)} (request ${requestId})`);
  return readProvisioned(json, req);
}

/** The answer checked against the request. Pure. */
export function readProvisioned(json: Record<string, any>, req: ProvisionRequest): Provisioned {
  if (json.tenantId !== req.tenantId || json.name !== req.name || json.exists !== true) throw new Error('the key service answered for a different tenant');
  const keys: Record<string, string> = {};
  for (const want of req.keys) {
    const got = (Array.isArray(json.keys) ? json.keys : []).filter((x: any) => x?.name === want.name);
    if (got.length !== 1 || got[0].purpose !== want.purpose || got[0].algorithm !== want.algorithm || got[0].state !== 'ACTIVE' || !KEY_ID.test(String(got[0].keyId)))
      throw new Error(`the key service's answer does not carry the key ${want.name} as asked`);
    keys[want.name] = got[0].keyId;
  }
  if (new Set(Object.values(keys)).size !== req.keys.length) throw new Error('the key service answered two names with one key');
  const tokens: Record<string, string> = {};
  for (const want of req.tokens) {
    const got = (Array.isArray(json.tokens) ? json.tokens : []).find((x: any) => x?.subject === want.subject);
    if (!got || !TOKEN.test(String(got.token))) throw new Error(`the key service returned no token for ${want.subject}`);
    tokens[want.subject] = got.token;
  }
  const made = json.made ?? {};
  return { keys, tokens, made: { tenant: made.tenant === true, callers: Array.isArray(made.callers) ? made.callers.map(String) : [], keys: Array.isArray(made.keys) ? made.keys.map(String) : [] } };
}

/**
 * The same request, sent synchronously over the operator's connection (kms-control-sync.mts): for the build's steps,
 * which are synchronous around the key custody. Makes whatever is missing; what exists with other rights is a refusal.
 */
export function provisionEstateSync(c: Control, req: ProvisionRequest, send: ControlSend = controlSend): Provisioned {
  const a = send(c, 'POST', '/control/v1/provision', req);
  if (a.status !== 200) throw new Error(`the key service refused the provisioning: HTTP ${a.status} ${String(a.json?.error?.code ?? '').replace(/[^A-Z_]/g, '').slice(0, 40)}`);
  return readProvisioned(a.json, req);
}
