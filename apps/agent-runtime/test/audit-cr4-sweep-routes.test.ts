// HOME-integration review item 4 — the sweep's fixes (audit CR-4, rule 1: a principal is taken from verified evidence, never
// from an argument). Fixtures as in audit-int-session-may-act-for. Originally: HOME-integration review, blocking item 1 (audit 2026-12-02 H-16, spec 448 §0): the runtime's "this session may act for
// this account" refused every real person whose credential is a PASSKEY or the KEY SERVICE's custodian. It asked only
// "is the subject the account", "is the subject agent a custodian" (never true — AgentAccount refuses an agent as
// custodian) and "is a wallet session's EOA a custodian". These run the routes with the session kinds the Home issues:
// a passkey session (principal = its credentialIdDigest), a custody-grade key-service session (principal = iss#sub, the
// custodian C_sub derived from the session), and a wallet session — each against accounts that credential custodies on
// chain, and accounts it does not.
import { installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import app from '../src/index.js';
import { deriveSubjectCustodian } from '../src/custody-oidc.js';

const ORIGIN = 'https://app.example.test';
const PERSON = '0x2222222222222222222222222222222222222222'; // her own agent
const ORG = '0x4444444444444444444444444444444444444444'; // created by her: her credential custodies it
const STRANGER_ORG = '0x6666666666666666666666666666666666666666'; // someone else's: nothing of hers custodies it
const PASSKEY = '0x' + 'a1'.repeat(32);
const WALLET = '0x' + '5a'.repeat(20);
const ROOT = 'ab'.repeat(32);
const GOOGLE = { iss: 'https://accounts.google.com', sub: '1234567890' };
const CHAIN = 84532; const RPC = 'https://rpc.example.test'; const KID = 'k1'; const ISS = 'https://home.example.test';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void; let cSub = '';
/** `${account}:${credential}` pairs that hold on chain (isCustodian / hasPasskey). */
let custodies = new Set<string>();
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
  cSub = (await deriveSubjectCustodian(GOOGLE, ROOT, { backend: 'local-aes' })).cSub.toLowerCase();
});
beforeEach(() => {
  custodies = new Set();
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('jwks')) return json(jwks);
    if (url.startsWith(RPC)) {
      const m = JSON.parse(String(init?.body ?? '{}'));
      const one = (x: { id: number; method: string; params: Array<{ to?: string; data?: string }> }) => {
        if (x.method !== 'eth_call') return { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: 'not in this test' } };
        const to = String(x.params[0]?.to).toLowerCase(); const data = String(x.params[0]?.data).toLowerCase();
        const arg = '0x' + data.slice(-64);
        const hit = [...custodies].some((k) => { const [a, c] = k.split(':'); return a === to && (c!.length === 42 ? arg.endsWith(c!.slice(2)) : arg === c); });
        return { jsonrpc: '2.0', id: x.id, result: '0x' + (hit ? '1' : '0').padStart(64, '0') };
      };
      return json(Array.isArray(m) ? m.map(one) : one(m));
    }
    return json({});
  }) as typeof fetch;
  installPasskeyRpc(CHAIN, [[PERSON, PASSKEY]]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

async function session(sub: string, principal: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { assurance: 'onchain-confirmed', ...principal } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const passkeySession = () => session(PERSON, { kind: 'passkey', id: PASSKEY, role: 'custody-grade' });
const kmsSession = (role = 'custody-grade') => session(PERSON, { kind: 'oidc', id: `${GOOGLE.iss}#${GOOGLE.sub}`, role });
const walletSession = () => session(PERSON, { kind: 'siwe-eoa', id: WALLET, role: 'custody-grade' });
const env = (over: Record<string, unknown> = {}) => ({ CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '3'.repeat(40), A2A_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_AES: 'true', A2A_CUSTODY_ROOT_KEY: ROOT, ...over }) as unknown as Parameters<typeof app.fetch>[1];
async function post(path: string, body: unknown, e = env()) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }), e);
}
const passedGate = (status: number) => ![401, 403].includes(status);


/** Each principal's interactions object, enough for the routes here: a vault read of a stored record. */
const links: Record<string, unknown> = {};
const INTERACTIONS = { idFromName: (n: string) => n, get: (n: string) => ({ fetch: async (req: Request) => {
  const op = new URL(req.url).pathname.split('/').pop();
  const b = (await req.json().catch(() => ({}))) as { recordType?: string };
  if (op === 'internal.coordination.vaultRead') return new Response(JSON.stringify({ ok: true, data: b.recordType === 'relationships.data' ? links[String(n).toLowerCase()] ?? null : null }));
  return new Response(JSON.stringify({ ok: true }));
} }) };
const VICTIM = STRANGER_ORG;

describe('the sweep\'s fixes: whose run, whose approval, whose agent (audit CR-4)', () => {
  it('/harness/durable starts a run only on an agent the session may act for', async () => {
    const e = env({ HARNESS_WORKFLOW: { create: async () => ({}), get: async () => ({}) }, INTERACTIONS, A2A_INTERNAL_MARKER: 'm' });
    expect((await post('/harness/durable', { session: await passkeySession(), addressee: VICTIM, intent: { goal: 'x' } }, e)).status).toBe(403);
  });
  it('/harness/approve delivers only the session\'s own approval', async () => {
    const e = env({ HARNESS_WORKFLOW: { create: async () => ({}), get: async () => ({}) }, INTERACTIONS, A2A_INTERNAL_MARKER: 'm' });
    const r = await post('/harness/approve', { session: await passkeySession(), addressee: ORG, runRef: 'drun-1', approval: { approver: VICTIM, digest: '0x' + '1'.repeat(64), signature: '0x01' } }, e);
    expect(r.status).toBe(403);
  });
  it('/resolution/grant: a row in her own record naming a victim as her child is not ownership', async () => {
    links[PERSON] = { orgs: { [VICTIM]: { relationship: 'steward', parent: PERSON } } };
    const r = await post('/resolution/grant', { session: await passkeySession(), requester: '0x' + '8'.repeat(40), targetAgent: VICTIM, prepare: true }, env({ INTERACTIONS, A2A_INTERNAL_MARKER: 'm' }));
    expect(r.status).toBe(403);
    custodies.add(`${ORG}:${PASSKEY}`);
    const mine = await post('/resolution/grant', { session: await passkeySession(), requester: '0x' + '8'.repeat(40), targetAgent: ORG, prepare: true }, env({ INTERACTIONS, A2A_INTERNAL_MARKER: 'm' }));
    expect(mine.status).not.toBe(403);
  });
  it('/harness/ops (estate): an agent her record merely SAYS she stewards is not in her view', async () => {
    links[PERSON] = { orgs: { [VICTIM]: { relationship: 'steward' } } };
    const r = await post('/harness/ops', { session: await passkeySession(), scope: 'estate', rebuild: true }, env({ OPS: {}, INTERACTIONS, A2A_INTERNAL_MARKER: 'm' }));
    expect(((await r.json()) as { total?: number }).total).toBe(1);
  });
});
