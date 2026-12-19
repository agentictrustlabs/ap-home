// Spec 448 §D / audit CR-5 (review): the runtime reads the Home's explicit demo mark (`principal.madeBy: "demo-persona"`),
// never the credential KIND — `siwe-eoa` is what every ordinary wallet sign-in mints too. A demo-marked session is
// accepted on every route a person's session is accepted on exactly when its subject is the persona or an account the
// persona's key custodies ON CHAIN, and refused otherwise. Each route family is asked both ways.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import app from '../src/index.js';
import { verifyHomeSession, verifyRelyingIdToken, DEMO_SESSION_MARK } from '../src/custody-oidc.js';
import { InteractionsDO, type InteractionsDeps } from '../src/interactions-do.js';
import { withRealAudit } from './helpers/audit-store.js';

const PERSONA = '0x3333333333333333333333333333333333333333';
const PERSONA_EOA = '0x9999999999999999999999999999999999999999';
const ORG = '0x4444444444444444444444444444444444444444';       // chartered by the persona: her key custodies it on chain
const ORG2 = '0x5555555555555555555555555555555555555555';      // also hers on chain; used only where the read must fail
const VICTIM = '0x2222222222222222222222222222222222222222';    // a real person: the persona's key custodies nothing here
const WALLET_EOA = '0x8888888888888888888888888888888888888888';
const CHAIN = 84532;
const BROKER_ISS = 'https://home.example.test';
const AUD = 'demo-sso';
const JWKS_URL = 'https://home.example.test/.well-known/jwks.json';
const RPC = 'https://rpc.example.test';
const KID = 'test-key-1';
const caip = (a: string) => `eip155:${CHAIN}:${a}`;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const DEMO_REFUSAL = /demo persona's session stands only for an agent her key custodies/;

/** On chain: the persona's key custodies the persona and her organization; the wallet custodies nothing listed. */
const custodies = (account: string, credential: string) => credential.toLowerCase() === PERSONA_EOA && [PERSONA, ORG, ORG2].includes(account.toLowerCase());

let signer: CryptoKey; let jwks: unknown; let restore: () => void; let chainReads = 0;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] };
  signer = kp.privateKey;
});
beforeEach(() => {
  chainReads = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url === BROKER_ISS + '/connect/session-status') return json({ active: true });
    if (url.includes('jwks')) return json(jwks);
    if (url.startsWith(RPC)) {
      const raw = init?.body ? String(init.body) : await (input as Request).text();
      const one = (m: { id: number; method: string; params: Array<{ to?: string; data?: string }> }) => {
        if (m.method === 'eth_chainId') return { jsonrpc: '2.0', id: m.id, result: '0x' + CHAIN.toString(16) };
        if (m.method !== 'eth_call') return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } };
        chainReads++;
        const to = String(m.params[0]?.to ?? ''); const cred = '0x' + String(m.params[0]?.data ?? '').slice(-40);
        return { jsonrpc: '2.0', id: m.id, result: '0x' + (custodies(to, cred) ? '1' : '0').padStart(64, '0') };
      };
      const msg = JSON.parse(raw);
      return json(Array.isArray(msg) ? msg.map(one) : one(msg));
    }
    return json({ ok: true });
  }) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

async function session(sub: string, principal: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const p = { iss: BROKER_ISS, aud: AUD, sub: caip(sub), iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { assurance: 'onchain-confirmed', role: 'custody-grade', ...principal } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const demo = (sub: string) => session(sub, { kind: 'siwe-eoa', id: PERSONA_EOA, madeBy: DEMO_SESSION_MARK });
const wallet = (sub: string) => session(sub, { kind: 'siwe-eoa', id: WALLET_EOA });

const ENV = { ESTATE_STAGE: 'development', CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: 'https://app.example.test', BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: AUD, MCP_URL: 'https://mcp.example.test' };
const env = () => ({ ...ENV }) as unknown as Parameters<typeof app.fetch>[1];
const ORIGIN = 'https://app.example.test';
afterEach(() => { delete process.env.CSRF_SECRET; });
async function post(path: string, body: unknown) {
  const e = { ...ENV, CSRF_SECRET: 'ab'.repeat(32) } as unknown as Parameters<typeof app.fetch>[1];
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }), e);
}
const errorOf = async (r: Response) => String(((await r.clone().json().catch(() => ({}))) as { error?: unknown }).error ?? '');

describe('verifyHomeSession reads the demo mark, not the credential kind (spec 448 §D)', () => {
  it.each([undefined, 'production', 'development ', 'undeclared'])('refuses a marked session at stage %s before any custody read', async (stage) => {
    const estate = { ...ENV, ESTATE_STAGE: stage };
    expect(await verifyHomeSession(await demo(PERSONA), estate)).toMatchObject({ ok: false, status: 403 });
    expect((await verifyHomeSession(await wallet(VICTIM), estate)).ok).toBe(true);
    expect(chainReads).toBe(0);
  });
  it('checks present custody on every use of the same signed demo session', async () => {
    const token = await demo(ORG);
    let count = 0;
    const isCustodian = async () => {
      count++;
      if (count === 3) throw new Error('read unavailable');
      return count === 1;
    };
    expect((await verifyHomeSession(token, ENV, { isCustodian })).ok).toBe(true);
    expect(await verifyHomeSession(token, ENV, { isCustodian })).toMatchObject({ ok: false, status: 403 });
    expect(await verifyHomeSession(token, ENV, { isCustodian })).toMatchObject({ ok: false, status: 403 });
    expect(count).toBe(3);
  });

  it('distinguishes a marked relying-app identity token from an ordinary token at the production boundary', async () => {
    const identity = async (marked: boolean, age = 0) => {
      const now = Math.floor(Date.now() / 1000);
      const encode = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));
      const claims = { iss: BROKER_ISS, aud: 'sample-client', sub: caip(PERSONA), iat: now - age, exp: now + 60,
        ...(marked ? { made_by: DEMO_SESSION_MARK } : {}) };
      const input = encode({ alg: 'ES256', kid: KID, typ: 'JWT' }) + '.' + encode(claims);
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, new TextEncoder().encode(input));
      return input + '.' + b64url(new Uint8Array(signature));
    };
    const cutoff = { ...ENV, SESSION_PROVENANCE_CUTOVER: String(Math.floor(Date.now()/1000) - 60) };
    expect(await verifyRelyingIdToken(await identity(false, 120), cutoff)).toMatchObject({ ok: false, status: 401 });
    expect(await verifyRelyingIdToken(await identity(false), cutoff)).toMatchObject({ ok: true });
    const marked = await identity(true);
    const production = { ...ENV, ESTATE_STAGE: 'production' };
    expect(await verifyRelyingIdToken(marked, production)).toMatchObject({ ok: false, status: 403 });
    expect(await verifyRelyingIdToken(marked, ENV)).toMatchObject({ ok: true });
    expect(await verifyRelyingIdToken(await identity(false), production)).toMatchObject({ ok: true });
    const original = globalThis.fetch;
    const requests: string[] = [];
    let response = Response.json({ active: true });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('jwks')) return original(input, init);
      requests.push(String(input));
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + marked);
      return response;
    }) as typeof fetch;
    expect((await verifyRelyingIdToken(marked, ENV)).ok).toBe(true);
    for (response of [
      Response.json({ active: false }), Response.json({ active: 'true' }), Response.json({ active: true }, { status: 503 }),
      new Response(null, { status: 302, headers: { location: 'https://untrusted.example.test' } }), new Response('not json'),
    ]) expect((await verifyRelyingIdToken(marked, ENV)).ok).toBe(false);
    expect((await verifyRelyingIdToken(marked, { ...ENV, BROKER_ISS: 'http://home.example.test' })).ok).toBe(false);
    expect((await verifyRelyingIdToken(await identity(false, -3600), ENV)).ok).toBe(false);
    expect(requests).toEqual(Array(6).fill(BROKER_ISS + '/connect/session-status'));
    globalThis.fetch = (async () => { throw new Error('unavailable'); }) as typeof fetch;
    expect((await verifyRelyingIdToken(marked, ENV)).ok).toBe(false);
  });
  it('a demo-marked session stands for the persona and for what her key custodies; for anyone else it is refused', async () => {
    expect((await verifyHomeSession(await demo(PERSONA), ENV)).ok).toBe(true);
    expect((await verifyHomeSession(await demo(ORG), ENV)).ok).toBe(true);
    const victim = await verifyHomeSession(await demo(VICTIM), ENV);
    expect(victim.ok).toBe(false);
    expect(!victim.ok && victim.status).toBe(403);
  });
  it('an ordinary wallet session (siwe-eoa, unmarked) is not judged as a demo session', async () => {
    const r = await verifyHomeSession(await wallet(VICTIM), ENV);
    expect(r.ok).toBe(true);
    expect(chainReads).toBe(0);
  });
  it('a marked session with no chain to read, a failed read, or a marked principal naming no EOA is refused', async () => {
    expect((await verifyHomeSession(await demo(ORG2), { ...ENV, RPC_URL: undefined })).ok).toBe(false);
    expect((await verifyHomeSession(await demo(ORG2), ENV, { isCustodian: async () => { throw new Error('rpc down'); } })).ok).toBe(false);
    expect((await verifyHomeSession(await session(PERSONA, { kind: 'passkey', id: 'cred-1', madeBy: DEMO_SESSION_MARK }), ENV)).ok).toBe(false);
  });
});

describe('every route family holds a demo session to on-chain custody, both ways (spec 448 §D)', () => {
  const families: Array<[string, (sub: string, token: string) => Promise<Response>]> = [
    ['/harness/ask', (sub, token) => post('/harness/ask', { session: token, addressee: sub, message: 'hello' })],
    ['/harness/budget', (sub, token) => post('/harness/budget', { session: token, addressee: sub })],
    ['/harness/ops', (sub, token) => post('/harness/ops', { session: token, scope: 'agent', addressee: sub })],
    ['/harness/runs', (sub, token) => post('/harness/runs', { session: token, addressee: sub })],
    ['/harness/confirmations (own records)', (sub, token) => post('/harness/confirmations', { session: token, addressee: sub })],
    ['/presence/beat', (_sub, token) => app.fetch(new Request('https://a2a.example.test/presence/beat', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}' }), env())],
  ];
  for (const [name, call] of families) {
    it(`${name}: refused for an account the persona's key does not custody; past the session gate for her organization`, async () => {
      const refused = await call(VICTIM, await demo(VICTIM));
      expect(refused.status).toBe(403);
      expect(await errorOf(refused)).toMatch(DEMO_REFUSAL);
      const accepted = await call(ORG, await demo(ORG));
      expect(await errorOf(accepted)).not.toMatch(DEMO_REFUSAL);
      expect(await errorOf(accepted)).not.toMatch(/invalid session|missing session/);
    });
  }
});

describe('the interactions object holds a demo session to on-chain custody (spec 448 §D)', () => {
  const object = (owner: string) => {
    const store = new Map<string, unknown>();
    const deps: InteractionsDeps = { isCustodian: async (a, c) => custodies(a, c), async erc1271() { return true; } };
    const dobj = new InteractionsDO(
      { id: { name: owner }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
      withRealAudit(ENV) as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
    );
    return { store, call: async (op: string, token: string, extra: Record<string, unknown> = {}) => dobj.fetch(new Request(`https://do.test/interactions/${owner}/${op}`, { method: 'POST', body: JSON.stringify({ session: token, ...extra }), headers: { 'Content-Type': 'application/json' } })) };
  };
  it('the owner op runs for the persona\'s organization and is refused for a person her key does not custody', async () => {
    const victim = object(VICTIM);
    const refused = await victim.call('runtime.host.put', await demo(VICTIM), { host: { v: 1, kind: 'container' } });
    expect([401, 403]).toContain(refused.status);
    expect(victim.store.get('runtime.host')).toBeUndefined();
    const org = object(ORG);
    const ok = await org.call('runtime.host.put', await demo(ORG), { host: { v: 1, kind: 'container' } });
    expect(ok.status).not.toBe(401);
    const err = await errorOf(ok);
    expect(err).not.toMatch(DEMO_REFUSAL);
    expect(err).not.toMatch(/does not custody/);
  });
});
