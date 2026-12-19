// HOME-integration review, blocking item 1 (audit 2026-12-02 H-16, spec 448 §0): the runtime's "this session may act for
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

describe('a PASSKEY person acts for what her passkey custodies (HOME-integration item 1)', () => {
  it('creating an organization: the reveal / name purchase from the new organization passes the sponsored gate', async () => {
    custodies.add(`${ORG}:${PASSKEY}`);
    expect(passedGate((await post('/account/build-call-userop', { sender: ORG, callData: '0x', session: await passkeySession() })).status)).toBe(true);
  });
  it('paying from her own treasury (custodied by her passkey) passes the sponsored build and submit gates', async () => {
    const TREASURY = '0x7777777777777777777777777777777777777777';
    custodies.add(`${TREASURY}:${PASSKEY}`);
    expect(passedGate((await post('/account/build-call-userop', { sender: TREASURY, callData: '0x', session: await passkeySession() })).status)).toBe(true);
    expect(passedGate((await post('/account/submit-call-userop', { userOp: { sender: TREASURY, nonce: '0', preVerificationGas: '0' }, session: await passkeySession() })).status)).toBe(true);
  });
  it('an organization her passkey does not custody is refused', async () => {
    custodies.add(`${ORG}:${PASSKEY}`);
    expect((await post('/account/build-call-userop', { sender: STRANGER_ORG, callData: '0x', session: await passkeySession() })).status).toBe(403);
  });
  it('the one-prompt approval batch for her organization (/harness/authorize) passes; for a stranger\'s it is refused', async () => {
    custodies.add(`${ORG}:${PASSKEY}`);
    const e = env({ APPROVED_HASH_REGISTRY: '0x' + '5'.repeat(40) });
    expect(passedGate((await post('/harness/authorize', { session: await passkeySession(), delegator: ORG, digests: ['0x' + '1'.repeat(64)] }, e)).status)).toBe(true);
    expect((await post('/harness/authorize', { session: await passkeySession(), delegator: STRANGER_ORG, digests: ['0x' + '1'.repeat(64)] }, e)).status).toBe(403);
  });
  it('a relayed direct deploy whose initial passkey is hers passes; another passkey is refused', async () => {
    const pk = { initialPasskeyX: '1', initialPasskeyY: '2', initialPasskeyRpIdHash: '0x' + '7'.repeat(64), salt: '1' };
    expect(passedGate((await post('/session/direct-deploy', { ...pk, initialPasskeyCredentialIdDigest: PASSKEY, session: await passkeySession() })).status)).toBe(true);
    expect((await post('/session/direct-deploy', { ...pk, initialPasskeyCredentialIdDigest: '0x' + 'b2'.repeat(32), session: await passkeySession() })).status).toBe(403);
  });
});

describe('a KEY-SERVICE (Google / email / phone) person acts for what her C_sub custodies (HOME-integration item 1)', () => {
  it('paying from her treasury, or acting for the organization she chartered: the sponsored gate passes', async () => {
    custodies.add(`${ORG}:${cSub}`);
    expect(passedGate((await post('/account/build-call-userop', { sender: ORG, callData: '0x', session: await kmsSession() })).status)).toBe(true);
  });
  it('an account C_sub does not custody is refused, and a login-grade session names no custodian at all', async () => {
    custodies.add(`${ORG}:${cSub}`);
    expect((await post('/account/build-call-userop', { sender: STRANGER_ORG, callData: '0x', session: await kmsSession() })).status).toBe(403);
    expect((await post('/account/build-call-userop', { sender: ORG, callData: '0x', session: await kmsSession('login-grade') })).status).toBe(403);
  });
  it('a direct deploy whose custodians include her C_sub passes', async () => {
    expect(passedGate((await post('/session/direct-deploy', { custodians: [cSub], salt: '1', session: await kmsSession() })).status)).toBe(true);
  });
});

describe('a WALLET person, and the account itself (controls)', () => {
  it('her wallet EOA custodies her treasury: passes; the account\'s own session: passes', async () => {
    custodies.add(`${ORG}:${WALLET}`);
    expect(passedGate((await post('/account/build-call-userop', { sender: ORG, callData: '0x', session: await walletSession() })).status)).toBe(true);
    expect(passedGate((await post('/account/build-call-userop', { sender: PERSON, callData: '0x', session: await passkeySession() })).status)).toBe(true);
  });
  it('an agent is never asked as a custodian: a fixture where the person\'s AGENT "custodies" the account does not pass', async () => {
    custodies.add(`${ORG}:${PERSON}`);
    expect((await post('/account/build-call-userop', { sender: ORG, callData: '0x', session: await passkeySession() })).status).toBe(403);
  });
});
