// Creating an agent asks its independent questions together (Ring 0 spec 466). What must not change: the runtime acts only
// for the account the session proves, and an account that is already there is never deployed again.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Hex } from 'viem';
import app from '../src/index.js';

const CHAIN = 84532; const ORIGIN = 'https://app.example.test'; const ISS = 'https://home.example.test'; const RPC = 'https://chain.example.test/';
const DERIVED = ('0x' + '61'.repeat(20)) as Hex; const OTHER = ('0x' + '22'.repeat(20)) as Hex;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = new TextEncoder();
let jwks: unknown; let key: CryptoKey; let code: Record<string, string>; let restore: () => void;
let asked: { method: string; at: number; to?: string }[];

beforeAll(async () => { // the runtime keeps the Home's public keys
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  key = kp.privateKey; jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }] };
});
beforeEach(() => {
  asked = []; code = {};
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('jwks')) return Response.json(jwks);
    const m = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: [{ to?: string } & string] };
    asked.push({ method: m.method, at: Date.now(), to: typeof m.params[0] === 'string' ? m.params[0] : m.params[0]?.to });
    await new Promise((r) => setTimeout(r, 40));
    const result = m.method === 'eth_call' ? encodeAbiParameters([{ type: 'address' }], [DERIVED]) : m.method === 'eth_getCode' ? (code[String(m.params[0]).toLowerCase()] ?? '0x') : undefined;
    return Response.json(result === undefined ? { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'stop here: ' + m.method } } : { jsonrpc: '2.0', id: m.id, result });
  }) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

async function post(path: string, person: string, extra: object = {}) {
  const env = { CHAIN_ID: String(CHAIN), RPC_URL: RPC, PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '3'.repeat(40), AGENT_ACCOUNT_FACTORY: '0x' + '9'.repeat(40), APPROVED_HASH_REGISTRY: '0x' + '5'.repeat(40), AGENT_RELATIONSHIP: '0x' + '4'.repeat(40),
    ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', A2A_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_AES: 'true', A2A_ALLOW_LOCAL_MASTER_KEY: 'true',
    A2A_CUSTODY_ROOT_KEY: '0x' + '42'.repeat(32), A2A_MASTER_PRIVATE_KEY: '0x' + '43'.repeat(32), A2A_SESSION_SECRET: 'cd'.repeat(32) } as never;
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${person}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'oidc', id: 'email#abc', iss: 'email', sub: 'abc', assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(claims)))}`;
  const session = `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(si))))}`;
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), env);
  const { token } = (await t.json()) as { token: string };
  const r = await app.fetch(new Request('https://a2a.example.test' + path, { method: 'POST', headers: { origin: ORIGIN, cookie: (t.headers.get('set-cookie') ?? '').split(';')[0]!, 'x-csrf-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ session, ...extra }) }), env);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const together = (n: number) => { const first = asked.slice(0, n); expect(first).toHaveLength(n); expect(first.at(-1)!.at - first[0]!.at).toBeLessThan(35); return first; };

describe('/custody/oidc/bootstrap', () => {
  it('derives the account and reads the session account\'s code together; one that is there is not deployed again', async () => {
    code[DERIVED] = '0x60';
    expect(await post('/custody/oidc/bootstrap', DERIVED)).toMatchObject({ status: 200, body: { ok: true, alreadyDeployed: true } });
    expect(together(2).map((c) => c.method).sort()).toEqual(['eth_call', 'eth_getCode']);
    expect(asked).toHaveLength(2);
  });
  it('a session for another account is refused, whether or not that account exists', async () => {
    for (const there of [false, true]) {
      if (there) code[OTHER] = '0x60';
      expect(await post('/custody/oidc/bootstrap', OTHER)).toMatchObject({ status: 403, body: { error: 'sa_mismatch' } });
    }
    expect(asked.some((c) => !['eth_call', 'eth_getCode'].includes(c.method))).toBe(false);
  });
});
describe('/custody/oidc/bootstrap-agent', () => {
  const treasury = (parent: string) => ({ kind: 'person-treasury', parent, nameLater: true });
  it('derives both addresses together, and refuses a session that does not prove the person', async () => {
    expect(await post('/custody/oidc/bootstrap-agent', OTHER, treasury(OTHER))).toMatchObject({ status: 403, body: { error: 'sa_mismatch' } });
    expect(together(2).map((c) => c.method)).toEqual(['eth_call', 'eth_call']);
    expect(asked).toHaveLength(2);
  });
  it('still refuses a parent that is not the person\'s', async () => {
    expect(await post('/custody/oidc/bootstrap-agent', DERIVED, treasury(OTHER))).toMatchObject({ status: 403, body: { error: 'parent_not_yours' } });
  });
});
