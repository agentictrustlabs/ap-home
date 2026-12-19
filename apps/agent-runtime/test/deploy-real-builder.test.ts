// A SPONSORED DEPLOY BUILT BY THE RUNTIME'S OWN BUILDER IS ONE ITS SUBMIT ACCEPTS (audit H-16; the sweep after the 2026-12-02
// rollout defect). The H-16 tests encode the deploy's initCode by hand (`createAgentAccount` with hand-chosen params); the
// submit's custody check decodes the initCode the build route produced through `AgentAccountClient.buildDeployUserOpForAgentAccount`.
// Here a passkey session builds through `/session/deploy` and submits exactly what came back: it must reach the relay (no
// 401/403/429), and the same built op submitted under a session whose passkey it does not install must be refused.
// Faked: the chain (the factory's counterfactual address, a block) and no bundler (a relay attempt answers 500).
import { installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { encodeAbiParameters } from 'viem';
import app from '../src/index.js';

const ORIGIN = 'https://app.example.test';
const PERSON = '0x2222222222222222222222222222222222222222';
const PASSKEY = '0x' + 'a1'.repeat(32);
const OTHER_PASSKEY = '0x' + 'b2'.repeat(32);
const SENDER = '0x' + '61'.repeat(20);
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
    const m = JSON.parse(String(init?.body ?? '{}'));
    const one = (x: { id: number; method: string }) => {
      if (x.method === 'eth_call') return { jsonrpc: '2.0', id: x.id, result: encodeAbiParameters([{ type: 'address' }], [SENDER as `0x${string}`]) };
      if (x.method === 'eth_getBlockByNumber') return { jsonrpc: '2.0', id: x.id, result: { number: '0x10', hash: '0x' + '0'.repeat(64), parentHash: '0x' + '0'.repeat(64), timestamp: '0x1', baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [], uncles: [], logsBloom: '0x' + '0'.repeat(512), miner: '0x' + '0'.repeat(40), difficulty: '0x0', extraData: '0x', nonce: '0x0000000000000000', sha3Uncles: '0x' + '0'.repeat(64), stateRoot: '0x' + '0'.repeat(64), transactionsRoot: '0x' + '0'.repeat(64), receiptsRoot: '0x' + '0'.repeat(64), size: '0x0', mixHash: '0x' + '0'.repeat(64), totalDifficulty: '0x0' } };
      if (x.method === 'eth_chainId') return { jsonrpc: '2.0', id: x.id, result: `0x${CHAIN.toString(16)}` };
      return { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: 'no bundler in this test' } };
    };
    return json(Array.isArray(m) ? m.map(one) : one(m));
  }) as typeof fetch;
  installPasskeyRpc(CHAIN, [[PERSON, PASSKEY], [PERSON, OTHER_PASSKEY]]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

async function passkeySession(passkey: string) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${PERSON}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: passkey, assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); } }; };
const env = () => ({ CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '3'.repeat(40), AGENT_ACCOUNT_FACTORY: '0x' + '9'.repeat(40), A2A_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_AES: 'true', A2A_CUSTODY_ROOT_KEY: 'ab'.repeat(32), BRIDGE_NONCES: kv(), SIGNUP_DEPLOY_DAILY_QUOTA: '1' }) as unknown as Parameters<typeof app.fetch>[1];
async function post(path: string, body: unknown, e: Parameters<typeof app.fetch>[1]) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body: JSON.stringify(body) }), e);
}
const reachedRelay = (s: number) => ![400, 401, 403, 429, 503].includes(s);

describe('the deploy the runtime builds is the deploy its submit accepts (audit H-16, real builder)', () => {
  it('a passkey session builds a deploy installing its passkey, and submitting exactly that op reaches the relay; the same op under another passkey is refused', async () => {
    const e = env();
    const build = await post('/session/deploy', { passkey: { credentialIdDigest: PASSKEY, pubKeyX: '1', pubKeyY: '2', rpIdHash: '0x' + 'cd'.repeat(32) }, session: await passkeySession(PASSKEY) }, e);
    const built = (await build.json()) as { ok?: boolean; userOp?: Record<string, unknown>; error?: string; detail?: string };
    expect(build.status, JSON.stringify(built)).toBe(200);
    expect(String(built.userOp?.initCode).toLowerCase().startsWith('0x' + '9'.repeat(40))).toBe(true);
    const signed = { ...built.userOp, signature: '0x' + 'ee'.repeat(65) };
    expect(reachedRelay((await post('/session/deploy/submit', { userOp: signed, session: await passkeySession(PASSKEY) }, e)).status)).toBe(true);
    expect((await post('/session/deploy/submit', { userOp: signed, session: await passkeySession(OTHER_PASSKEY) }, e)).status).toBe(403);
  });
});
