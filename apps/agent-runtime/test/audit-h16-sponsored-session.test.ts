// Negative twins for audit 2026-12-02 H-16 (spec 448 §0): every sponsored or relayed call except sign-up's first deploy
// requires the Home session of the account it is for (its own, a custodian's on chain, or a steward's); sign-up's deploy
// is capped per estate per day; the pre-session submit relays only a deploy.
import { installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import app from '../src/index.js';

const ORIGIN = 'https://app.example.test';
const ALICE = '0x2222222222222222222222222222222222222222';
const TREASURY = '0x4444444444444444444444444444444444444444'; // Alice's PASSKEY custodies it on chain (an agent never custodies one)
const ALICE_PASSKEY = '0x' + 'a1'.repeat(32); // the credentialIdDigest her session names
const VICTIM = '0x6666666666666666666666666666666666666666';
const CHAIN = 84532; const RPC = 'https://rpc.example.test'; const KID = 'k1'; const ISS = 'https://home.example.test';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('jwks')) return json(jwks);
    if (url.startsWith(RPC)) {
      const m = JSON.parse(String(init?.body ?? '{}'));
      const one = (x: { id: number; method: string; params: Array<{ to?: string; data?: string }> }) => x.method === 'eth_call'
        ? { jsonrpc: '2.0', id: x.id, result: '0x' + ((String(x.params[0]?.to).toLowerCase() === TREASURY && String(x.params[0]?.data).toLowerCase().endsWith(ALICE_PASSKEY.slice(2))) ? '1' : '0').padStart(64, '0') }
        : { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: 'not in this test' } };
      return json(Array.isArray(m) ? m.map(one) : one(m));
    }
    return json({});
  }) as typeof fetch;
  installPasskeyRpc(CHAIN, [[ALICE, ALICE_PASSKEY]]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => { restore(); delete process.env.CSRF_SECRET; });

async function session(sub: string, role: 'custody-grade' | 'login-grade' = 'custody-grade') {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: ALICE_PASSKEY, assurance: 'onchain-confirmed', role } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); } }; };
const env = (over: Record<string, unknown> = {}) => ({ CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '3'.repeat(40), ...over }) as unknown as Parameters<typeof app.fetch>[1];
async function post(path: string, body: unknown, e = env(), headers: Record<string, string> = {}) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), e);
}

describe('a sponsored call is for the account whose session asks (audit H-16)', () => {
  it('build-call-userop: no session 401; another person\'s session 403; her own, or a custodian\'s (her treasury), past the gate', async () => {
    expect((await post('/account/build-call-userop', { sender: VICTIM, callData: '0x' })).status).toBe(401);
    expect((await post('/account/build-call-userop', { sender: VICTIM, callData: '0x', session: await session(ALICE) })).status).toBe(403);
    for (const sender of [ALICE, TREASURY]) {
      const r = await post('/account/build-call-userop', { sender, callData: '0x', session: await session(ALICE) });
      expect([401, 403], sender).not.toContain(r.status);
    }
  });
  it('submit-call-userop: the session must stand for the userOp\'s sender', async () => {
    expect((await post('/account/submit-call-userop', { userOp: { sender: VICTIM, nonce: '0', preVerificationGas: '0' } })).status).toBe(401);
    expect((await post('/account/submit-call-userop', { userOp: { sender: VICTIM, nonce: '0', preVerificationGas: '0' }, session: await session(ALICE) })).status).toBe(403);
  });
  it('/harness/authorize: the sponsored delegator is one the session stands for', async () => {
    const r = await post('/harness/authorize', { session: await session(ALICE), delegator: VICTIM, digests: ['0x' + '1'.repeat(64)] }, env({ APPROVED_HASH_REGISTRY: '0x' + '5'.repeat(40) }));
    expect(r.status).toBe(403);
  });
});

describe('sign-up sponsorship is capped per estate and relays only a deploy (audit H-16, spec 448 §0)', () => {
  it('the pre-session submit refuses a userOp that creates no account', async () => {
    const r = await post('/session/deploy/submit', { userOp: { sender: VICTIM, initCode: '0x', nonce: '0', preVerificationGas: '0' } });
    expect(r.status).toBe(400);
  });
  // A deploy userOp shape that passes the route's own checks and reaches the quota (relaying it then fails in this test).
  const deployOp = () => ({ sender: VICTIM, initCode: '0x' + 'ab'.repeat(40), nonce: '0', preVerificationGas: '0' });
  it('a pre-session sign-up deploy SUBMITTED for sponsorship counts against the estate\'s daily quota (REVIEW2 HOME-integration quota)', async () => {
    const e = env({ BRIDGE_NONCES: kv(), SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    expect((await post('/session/deploy/submit', { userOp: deployOp() }, e)).status).not.toBe(429);
    expect((await post('/session/deploy/submit', { userOp: deployOp() }, e)).status).toBe(429);
    // No counter bound: refused, never uncounted.
    expect((await post('/session/deploy/submit', { userOp: deployOp() })).status).toBe(503);
  });
  it('anonymous BUILD requests do not spend the estate\'s quota: the day\'s sign-up survives any number of them (REVIEW2 HOME-integration quota)', async () => {
    const e = env({ BRIDGE_NONCES: kv(), SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    for (let i = 0; i < 5; i++) expect((await post('/session/deploy', { custodians: [ALICE] }, e, { 'cf-connecting-ip': `198.51.100.${i}` })).status).not.toBe(429);
    expect((await post('/session/deploy/submit', { userOp: deployOp() }, e)).status).not.toBe(429);
  });
  it('anonymous BUILD requests are limited per source address by the rate limiter (REVIEW2 HOME-integration quota)', async () => {
    const e = env({ BRIDGE_NONCES: kv() });
    const from = { 'cf-connecting-ip': '203.0.113.77' };
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await post('/session/deploy', { custodians: [ALICE] }, e, from)).status);
    expect(statuses.slice(0, 30)).not.toContain(429);
    expect(statuses[30]).toBe(429);
    // Another address is not held back by the first one's requests.
    expect((await post('/session/deploy', { custodians: [ALICE] }, e, { 'cf-connecting-ip': '203.0.113.78' })).status).not.toBe(429);
  });
  it('a deploy for VICTIM under Alice\'s session is NOT an uncounted session deploy: custody-grade is refused, login-grade is counted as a sign-up (REVIEW2 HOME-integration Q1, negative twin of the old "not counted" test)', async () => {
    const e = env({ BRIDGE_NONCES: kv(), SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    // Her custody-grade session, an account her credential will not custody: refused at build and at submit.
    expect((await post('/session/deploy', { custodians: [VICTIM], session: await session(ALICE) }, e)).status).toBe(403);
    expect((await post('/session/deploy/submit', { userOp: deployOp(), session: await session(ALICE) }, e)).status).toBe(403);
    // Her login-grade session names no credential: the deploy is a sign-up — the day's one passes, the next is 429.
    expect((await post('/session/deploy/submit', { userOp: deployOp(), session: await session(ALICE, 'login-grade') }, e)).status).not.toBe(429);
    expect((await post('/session/deploy/submit', { userOp: deployOp(), session: await session(ALICE, 'login-grade') }, e)).status).toBe(429);
    // A presented session that does not verify is refused, never counted as a sign-up instead.
    expect((await post('/session/deploy/submit', { userOp: deployOp(), session: 'not-a-session' }, e)).status).toBe(401);
  });
});

describe('relayed custody changes and direct deploys are for the account whose session asks (audit H-16)', () => {
  const CP = '0x' + '7'.repeat(40);
  it('custody-schedule / custody-apply refuse without the account\'s session', async () => {
    const e = env({ CUSTODY_POLICY: CP, A2A_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_AES: 'true', A2A_CUSTODY_ROOT_KEY: 'ab'.repeat(32) });
    const sched = await post('/session/custody-schedule', { custodyPolicy: CP, account: VICTIM, action: 1, args: '0x', quorumSigs: '0x', session: await session(ALICE) }, e);
    expect(sched.status).toBe(403);
    const apply = await post('/session/custody-apply', { custodyPolicy: CP, account: VICTIM, changeId: '1', quorumSigs: '0x' }, e);
    expect(apply.status).toBe(401);
  });
  it('direct-deploy refuses a session that is none of the new account\'s custodians', async () => {
    const r = await post('/session/direct-deploy', { custodians: [VICTIM], salt: '1', session: await session(ALICE) });
    expect(r.status).toBe(403);
  });
});

describe('the Home asks the one predicate (REVIEW2 HOME-integration B3)', () => {
  const ask = async (account: string, role?: 'custody-grade' | 'login-grade') => (await (await post('/session/may-act-for', { session: await session(ALICE, role), account })).json()) as { ok: boolean; may?: boolean; by?: string };
  it('/session/may-act-for answers mayActFor for the asking session, at custody grade only', async () => {
    expect(await ask(ALICE)).toMatchObject({ ok: true, may: true, by: 'self' });
    expect(await ask(TREASURY)).toMatchObject({ ok: true, may: true, by: 'custody' });
    expect(await ask(VICTIM)).toMatchObject({ ok: true, may: false });
    expect(await ask(ALICE, 'login-grade')).toMatchObject({ ok: true, may: false });
    expect((await post('/session/may-act-for', { session: 'forged', account: ALICE })).status).toBe(401);
  });
});
