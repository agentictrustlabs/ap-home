// Audit 2026-12-02 H-16 (spec 448 §0), REVIEW2 HOME-integration Q1: a deploy is sponsored "under a session" only when
// that session is custody-grade AND its own credential (the one that signed the session — `actorOfSession`, the notion
// `mayActFor` uses) will custody the new account, read from the deploy's own init data (`custodians` / `passkey` at build,
// the factory's `createAgentAccount` init params decoded from the initCode at submit). Any other deploy is a sign-up:
// counted against the estate's quota and the per-address limit, or refused when it names custody that is not the
// caller's. Authenticated deploys are capped per verified person per UTC day (`SESSION_DEPLOY_DAILY_CAP`, default 50).
import { installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import app from '../src/index.js';
import { deriveSubjectCustodian } from '../src/custody-oidc.js';

const ORIGIN = 'https://app.example.test';
const PERSON = '0x2222222222222222222222222222222222222222';
const OTHER_PERSON = '0x3333333333333333333333333333333333333333';
const PASSKEY = '0x' + 'a1'.repeat(32);
const WALLET = '0x' + '5a'.repeat(20);
const PERSONA = '0x' + '7c'.repeat(20); // a demo persona's seeded EOA (the Home holds its key)
const FACTORY = '0x' + '9'.repeat(40);
const ROOT = 'ab'.repeat(32);
const GOOGLE = { iss: 'https://accounts.google.com', sub: '1234567890' };
const ZERO32 = ('0x' + '0'.repeat(64)) as Hex;
const CHAIN = 84532; const RPC = 'https://rpc.example.test'; const KID = 'k1'; const ISS = 'https://home.example.test';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void; let cSub = '';
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
  cSub = (await deriveSubjectCustodian(GOOGLE, ROOT, { backend: 'local-aes' })).cSub.toLowerCase();
});
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('jwks')) return json(jwks);
    // The chain knows one thing: the demo persona's key custodies her own agent (what lets her session verify at all).
    // No bundler: a deploy that passes every gate fails at the relay (500), never 401/403/429.
    const m = JSON.parse(String(init?.body ?? '{}'));
    const one = (x: { id: number; method: string; params: Array<{ to?: string; data?: string }> }) => x.method === 'eth_call'
      ? { jsonrpc: '2.0', id: x.id, result: '0x' + ((String(x.params[0]?.to).toLowerCase() === PERSON && String(x.params[0]?.data).toLowerCase().endsWith(PERSONA.slice(2))) ? '1' : '0').padStart(64, '0') }
      : { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: 'not in this test' } };
    return json(Array.isArray(m) ? m.map(one) : one(m));
  }) as typeof fetch;
  installPasskeyRpc(CHAIN, [[PERSON, PASSKEY], [OTHER_PERSON, PASSKEY]]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

async function session(sub: string, principal: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { assurance: 'onchain-confirmed', ...principal } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const passkeySession = (who = PERSON) => session(who, { kind: 'passkey', id: PASSKEY, role: 'custody-grade' });
const kmsSession = () => session(PERSON, { kind: 'oidc', id: `${GOOGLE.iss}#${GOOGLE.sub}`, role: 'custody-grade' });
const walletSession = () => session(PERSON, { kind: 'siwe-eoa', id: WALLET, role: 'custody-grade' });
const personaSession = () => session(PERSON, { kind: 'siwe-eoa', id: PERSONA, role: 'custody-grade', madeBy: 'demo-persona' });
const loginSession = () => session(PERSON, { kind: 'oidc', id: `${GOOGLE.iss}#${GOOGLE.sub}`, role: 'login-grade' });

const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); } }; };
const env = (over: Record<string, unknown> = {}) => ({ ESTATE_STAGE: 'development', CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '3'.repeat(40), AGENT_ACCOUNT_FACTORY: FACTORY, A2A_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_AES: 'true', A2A_CUSTODY_ROOT_KEY: ROOT, BRIDGE_NONCES: kv(), ...over }) as unknown as Parameters<typeof app.fetch>[1];
async function post(path: string, body: unknown, e: Parameters<typeof app.fetch>[1], ip: string) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify(body) }), e);
}
const reachedRelay = (s: number) => ![400, 401, 403, 429, 503].includes(s);

/** A deploy userOp as `/session/deploy` builds it: initCode = factory ‖ createAgentAccount(initParams, overrides, salt). */
function deployOp(sender: string, custody: { custodians?: string[]; passkey?: string }, factory = FACTORY) {
  const data = encodeFunctionData({
    abi: agentAccountFactoryAbi,
    functionName: 'createAgentAccount',
    args: [
      { mode: 0, custodians: (custody.custodians ?? []) as Address[], trustees: [], initialPasskeyCredentialIdDigest: (custody.passkey ?? ZERO32) as Hex, initialPasskeyX: custody.passkey ? 1n : 0n, initialPasskeyY: custody.passkey ? 1n : 0n, initialPasskeyRpIdHash: custody.passkey ? (('0x' + 'cd'.repeat(32)) as Hex) : ZERO32 },
      [0, 0, 0, 0, 0, 0, 0],
      1n,
    ],
  } as never);
  return { sender, initCode: factory + data.slice(2), nonce: '0', preVerificationGas: '0' };
}
const senderN = (i: number) => '0x' + (0x6000 + i).toString(16).padStart(40, '0');

describe('REVIEW2 HOME-integration Q1 — a session does not buy uncapped sponsored deploys of accounts it does not control (audit H-16)', () => {
  it('the reviewer\'s run: quota 1, a LOGIN-GRADE session submitting 25 deploys for 25 arbitrary senders — at most the one sign-up of the day reaches the relay', async () => {
    const e = env({ SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) {
      const victim = senderN(i);
      statuses.push((await post('/session/deploy/submit', { userOp: deployOp(victim, { custodians: [victim] }), session: await loginSession() }, e, '192.0.2.1')).status);
    }
    expect(statuses.filter(reachedRelay).length).toBeLessThanOrEqual(1);
    expect(statuses.slice(1).every((s) => s === 429)).toBe(true);
  });

  it('a custody-grade session deploying an account its own credential will not custody is refused — at build and at submit (the branch\'s old "VICTIM under Alice\'s session" test, inverted)', async () => {
    const e = env({ SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    const VICTIM = '0x6666666666666666666666666666666666666666';
    expect((await post('/session/deploy', { custodians: [VICTIM], session: await passkeySession() }, e, '192.0.2.2')).status).toBe(403);
    expect((await post('/session/deploy/submit', { userOp: deployOp(VICTIM, { custodians: [VICTIM] }), session: await passkeySession() }, e, '192.0.2.2')).status).toBe(403);
    // A wallet session naming someone else's passkey, a passkey session naming someone else's: refused too.
    expect((await post('/session/deploy/submit', { userOp: deployOp(VICTIM, { passkey: '0x' + 'b2'.repeat(32) }), session: await passkeySession() }, e, '192.0.2.2')).status).toBe(403);
    expect((await post('/session/deploy/submit', { userOp: deployOp(VICTIM, { custodians: [VICTIM] }), session: await walletSession() }, e, '192.0.2.2')).status).toBe(403);
    // Init data aimed at another factory is not this estate's account shape: refused, never read as "hers".
    expect((await post('/session/deploy/submit', { userOp: deployOp(VICTIM, { passkey: PASSKEY }, '0x' + '8'.repeat(40)), session: await passkeySession() }, e, '192.0.2.2')).status).toBe(403);
    // ...and none of it spent the day's sign-up.
    expect(reachedRelay((await post('/session/deploy/submit', { userOp: deployOp(VICTIM, { custodians: [VICTIM] }) }, e, '192.0.2.3')).status)).toBe(true);
  });

  it('authenticated deploys are capped per verified person per day (SESSION_DEPLOY_DAILY_CAP); another person is not held back', async () => {
    const e = env({ SIGNUP_DEPLOY_DAILY_QUOTA: '1', SESSION_DEPLOY_DAILY_CAP: '2' });
    const mine = () => deployOp(senderN(900), { passkey: PASSKEY });
    expect(reachedRelay((await post('/session/deploy/submit', { userOp: mine(), session: await passkeySession() }, e, '192.0.2.4')).status)).toBe(true);
    expect(reachedRelay((await post('/session/deploy/submit', { userOp: mine(), session: await passkeySession() }, e, '192.0.2.4')).status)).toBe(true);
    const over = await post('/session/deploy/submit', { userOp: mine(), session: await passkeySession() }, e, '192.0.2.4');
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: string }).error).toMatch(/2 a day/);
    expect(reachedRelay((await post('/session/deploy/submit', { userOp: mine(), session: await passkeySession(OTHER_PERSON) }, e, '192.0.2.4')).status)).toBe(true);
    // Undeclared: 50 a day.
    const d = env({ SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    const s: number[] = [];
    for (let i = 0; i < 51; i++) s.push((await post('/session/deploy/submit', { userOp: mine(), session: await passkeySession() }, d, '192.0.2.5')).status);
    expect(s.slice(0, 50).filter((x) => x === 429)).toEqual([]);
    expect(s[50]).toBe(429);
  });

  it('pre-session sign-up SUBMITS are limited per source address (10 an hour per isolate), not only by the estate\'s day', async () => {
    const e = env({ SIGNUP_DEPLOY_DAILY_QUOTA: '1000' });
    const s: number[] = [];
    for (let i = 0; i < 11; i++) s.push((await post('/session/deploy/submit', { userOp: deployOp(senderN(i), { custodians: [senderN(i)] }) }, e, '198.51.100.200')).status);
    expect(s.slice(0, 10).filter((x) => x === 429)).toEqual([]);
    expect(s[10]).toBe(429);
    // Another address is not held back by the first one's submits.
    expect(reachedRelay((await post('/session/deploy/submit', { userOp: deployOp(senderN(50), { custodians: [senderN(50)] }) }, e, '198.51.100.201')).status)).toBe(true);
  });
});

describe('people keep doing what they do: sign up, create an organization, charter a team, create a treasury (spec 448 §D)', () => {
  // Each create is one build + one submit whose custody is the caller's own credential; none spends the estate's
  // sign-up of the day, and each gets past every gate to the relay.
  const cases: Array<[string, () => Promise<string>, () => { build: Record<string, unknown>; op: ReturnType<typeof deployOp> }]> = [
    ['a passkey session', passkeySession, () => ({ build: { initMethod: 'passkey', credentialIdDigest: PASSKEY, pubKeyX: '1', pubKeyY: '1', rpIdHash: '0x' + 'cd'.repeat(32), salt: '7' }, op: deployOp(senderN(700), { passkey: PASSKEY }) })],
    ['a key-service session', kmsSession, () => ({ build: { custodians: [cSub], salt: '7' }, op: deployOp(senderN(701), { custodians: [cSub] }) })],
    ['a wallet session', walletSession, () => ({ build: { initMethod: 'eoa', owner: WALLET, salt: '7' }, op: deployOp(senderN(702), { custodians: [WALLET] }) })],
    ['a demo-persona session', personaSession, () => ({ build: { initMethod: 'eoa', owner: PERSONA, salt: '7' }, op: deployOp(senderN(703), { custodians: [PERSONA] }) })],
  ];
  for (const [label, mk, shape] of cases) {
    it(`${label}: organization, team, treasury pass under the session and leave the day's sign-up; sign-up itself still works`, async () => {
      const e = env({ SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
      const ip = `203.0.113.${cases.findIndex((c) => c[0] === label) + 10}`;
      for (const what of ['organization', 'team', 'treasury']) {
        const { build, op } = shape();
        expect(reachedRelay((await post('/session/deploy', { ...build, session: await mk() }, e, ip)).status), `${what} build`).toBe(true);
        expect(reachedRelay((await post('/session/deploy/submit', { userOp: op, session: await mk() }, e, ip)).status), `${what} submit`).toBe(true);
      }
      // Sign-up (no session yet): build and submit, the day's one.
      const { build, op } = shape();
      expect(reachedRelay((await post('/session/deploy', build, e, ip)).status)).toBe(true);
      expect(reachedRelay((await post('/session/deploy/submit', { userOp: op }, e, ip)).status)).toBe(true);
    });
  }
});

describe('a production account deploy is metered before sponsorship', () => {
  it('does not issue a build with a full quota, including two accounts using one passkey', async () => {
    const { sqliteD1 } = await import('./helpers/audit-store.js');
    const { reserveDeploy } = await import('../src/sponsorship-limits.js');
    const { db } = sqliteD1();
    const quota = { OPS: db, SESSION_DEPLOY_DAILY_CAP: '1', SIGNUP_DEPLOY_DAILY_QUOTA: '1' };
    const runtime = env({
      ...quota, ESTATE_STAGE: 'production', A2A_KMS_BACKEND: 'agentic-kms',
      A2A_CUSTODY_KMS_BACKEND: 'local-aes', AKCS_BASE_URL: 'https://kms.example', AKCS_TENANT_ID: 'test',
      AKCS_RELAY_KEY_ID: 'relay', AKCS_TOKEN: 'synthetic',
      PAYMASTER_VERIFYING_SIGNER: WALLET, SUBJECT_SA_MAP: kv(),
    });
    const source = '203.0.113.210';
    expect(await reserveDeploy(quota,'sign-up',source,'build')).toBeNull();
    expect(await reserveDeploy(quota,{person:PERSON,credential:'passkey:'+PASSKEY},source,'build')).toBeNull();
    const body = { initMethod:'passkey',credentialIdDigest:PASSKEY,pubKeyX:'1',pubKeyY:'1',rpIdHash:'0x'+'a'.repeat(64) };
    expect((await post('/session/deploy',body,runtime,source)).status).toBe(429);
    expect((await post('/session/deploy',{...body,session:await passkeySession(OTHER_PERSON)},runtime,source)).status).toBe(429);
    expect(await reserveDeploy(quota,'sign-up',source,'submit')).toBeNull();
    const userOp = deployOp(senderN(710), { passkey:PASSKEY });
    expect((await post('/session/deploy/submit',{userOp},runtime,source)).status).toBe(429);
  });
});
