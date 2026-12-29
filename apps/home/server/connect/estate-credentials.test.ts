// POST /connect/estate-credentials: one request for both of the estate's credentials after sign-in (spec 465 §6.3).
// The sign-in here is the real one (email-start / email-verify over the runtime's challenge module with in-memory
// ports), so the receipt this route presents is the one a correct code really left. The runtime is a recording stub.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../_lib/email-sender', () => ({
  emailSendingEnabled: () => true, otpEmail: (to: string, code: string) => ({ to, code }), sendEmail: async () => ({ ok: true }),
}));
const kms = { answer: { ok: false, reason: 'unset' } as { ok: true; agentId: string } | { ok: false; reason: string } };
vi.mock('../_lib/kms-resolve', () => ({ resolveKmsAgent: async () => kms.answer }));
vi.mock('../_lib/retired-facet', () => ({ retiredFacet: async () => false }));

import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { onRequestPost as start } from './email-start';
import { onRequestPost as verify } from './email-verify';
import { estateCredentialsDeps, estateEmailOffered, makeEstateCredentials, WAITING_RECEIPT_SECONDS, type EstateCredentialsDeps } from './estate-credentials';
import { readMailboxReceipt } from '../_lib/mailbox-challenge';
import { verifyMailboxReceipt, type MailboxChallengeService, type MailboxReceiptKey } from '@ap-home/shared/mailbox-receipt';
import { createMailboxChallenge, memoryMailboxChallengeStorage, webCryptoMailboxSigner } from '../../../agent-runtime/src/evidence/mailbox-challenge';

const HOST = 'home.example.test', ORIGIN = `https://${HOST}`, RUNTIME = 'https://runtime.example.test';
const ESTATE = 'test-estate', AUDIENCE = 'urn:example:estate-issuer';
const AGENT = 'eip155:34348:0x' + 'ab'.repeat(20), PASSKEY_AGENT = 'eip155:34348:0x' + 'ef'.repeat(20);
const EMAIL = 'person@example.test';

function kv() {
  const m = new Map<string, string>();
  const ttl = new Map<string, number | undefined>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string, o?: { expirationTtl?: number }) => { m.set(k, v); ttl.set(k, o?.expirationTtl); },
    delete: async (k: string) => void m.delete(k),
    incr: async (k: string) => { const n = Number(m.get(k) ?? 0) + 1; m.set(k, String(n)); return n; },
    list: async () => ({ keys: [...m.keys()].map((name) => ({ name })), list_complete: true }),
    ttl: async (_key: string): Promise<number | null> => null,
    m, ttls: ttl,
  };
}
type Env = Record<string, unknown> & { AUTH_CODES: ReturnType<typeof kv> };

let brokerJwk = '';
async function estate(over: Record<string, unknown> = {}) {
  if (!brokerJwk) brokerJwk = JSON.stringify(await crypto.subtle.exportKey('jwk', (await generateBrokerKeypair('ES256')).privateKey));
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const publicKey = { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } as MailboxReceiptKey;
  const mailed: string[] = [];
  const challenge = createMailboxChallenge(
    { estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, publicKey, commitmentKey: new Uint8Array(32).fill(3) },
    { storage: memoryMailboxChallengeStorage(), now: () => Math.floor(Date.now() / 1000), random: (n) => crypto.getRandomValues(new Uint8Array(n)),
      mail: { send: async (m) => void mailed.push(m.code) }, signer: webCryptoMailboxSigner(pair.privateKey) });
  const binding: Pick<MailboxChallengeService, 'start' | 'check' | 'bind'> = {
    start: (i) => challenge.start(i), check: (i) => challenge.check(i), bind: (i) => challenge.bind(i),
  };
  const env: Env = {
    AUTH_CODES: kv(), DEMO_SSO_AUD: 'demo-sso', BROKER_PRIVATE_JWK: brokerJwk, BROKER_KID: 'test-broker', ALLOWED_ISSUER_HOSTS: HOST, RPC_URL: 'http://localhost:0',
    MAILBOX_CHALLENGE: binding, MAILBOX_RECEIPT_JWK: JSON.stringify(publicKey),
    MAILBOX_RECEIPT_ESTATE: ESTATE, MAILBOX_RECEIPT_ORIGIN: ORIGIN, MAILBOX_RECEIPT_AUDIENCE: AUDIENCE,
    ESTATE_EMAIL_CREDENTIAL: 'true', ...over,
  };
  return { env, mailed, publicKey };
}

/** Sign in with email: one code. The token is the session; the receipt stays on the server. */
async function signInWithEmail(e: Awaited<ReturnType<typeof estate>>): Promise<string> {
  const post = (path: string, body: unknown) => new Request(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': '203.0.113.7' } });
  expect((await start({ request: post('/connect/email/start', { email: EMAIL }), env: e.env } as never)).status).toBe(200);
  const r = await verify({ request: post('/connect/email/verify', { email: EMAIL, otp: e.mailed.at(-1)! }), env: e.env } as never);
  expect(r.status).toBe(200);
  return (await r.json() as { token: string }).token;
}
async function passkeySession(env: Env): Promise<string> {
  const { getServer } = await import('../_lib/server-broker');
  const { signer } = await getServer(env as never);
  return mintAgentSession({ sub: PASSKEY_AGENT as never, principal: { kind: 'passkey', id: '0x' + '11'.repeat(32), assurance: 'onchain-confirmed', role: 'custody-grade' },
    assurance: 'onchain-confirmed', aud: 'demo-sso', iss: ORIGIN, ttlSeconds: 600 }, signer);
}

const VALID = { held: true, standing: 'valid', issuer: 'did:web:home.example.test:a:0x' + '12'.repeat(20), validFrom: '2026-12-25T00:00:00.000Z', validUntil: '2027-12-25T00:00:00.000Z' };
const NONE = { held: false };
type Sent = { url: string; headers: Record<string, string>; body: { action: string; types: string[]; receipt?: string } };
/** The runtime, recording what it was asked. `reply` decides the answer from the command. */
function runtime(reply: (body: Sent['body']) => { status?: number; json: unknown }) {
  const sent: Sent[] = [];
  const deps: Partial<EstateCredentialsDeps> = {
    runtime: () => RUNTIME,
    fetch: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Sent['body'];
      sent.push({ url, headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>)), body });
      const out = reply(body);
      return new Response(JSON.stringify(out.json), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } });
    }) as never,
  };
  return { sent, deps };
}
// The real session reader, with the runtime and (when given) the clock swapped out.
const route = (deps: Partial<EstateCredentialsDeps>, now?: () => number) =>
  makeEstateCredentials({ ...estateCredentialsDeps, runtime: () => RUNTIME, ...(now ? { now } : {}), ...deps });
const ask = (handler: ReturnType<typeof makeEstateCredentials>, env: Env, token: string | null, body: unknown = { action: 'connect' }) =>
  handler({ request: new Request(`${ORIGIN}/connect/estate-credentials`, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf.fixture', ...(token ? { authorization: `Bearer ${token}` } : {}) } }), env });

beforeEach(() => { kms.answer = { ok: true, agentId: AGENT }; });

describe('one request after an email sign-in', () => {
  it('asks the runtime once for both types with the receipt the code left, and never shows the receipt to the browser', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    const rt = runtime(() => ({ json: { results: { member: VALID, email: { ...VALID, validUntil: '2027-01-24T00:00:00.000Z' } } } }));
    const r = await ask(route(rt.deps), e.env, token);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({ enabled: true, emailOffered: true, results: { member: VALID, email: { ...VALID, validUntil: '2027-01-24T00:00:00.000Z' } } });
    expect(rt.sent).toHaveLength(1);
    const [sent] = rt.sent;
    expect(sent!.url).toBe(RUNTIME + '/session/estate-membership');
    expect(sent!.body.action).toBe('connect');
    expect(sent!.body.types).toEqual(['member', 'email']);
    // The receipt is the estate's own, for the session's agent, and it is what the sign-in kept.
    expect(sent!.body.receipt).toBe(await readMailboxReceipt(e.env.AUTH_CODES, e.env as never, AGENT));
    const verdict = await verifyMailboxReceipt(sent!.body.receipt!, { key: e.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: Math.floor(Date.now() / 1000) });
    expect(verdict.ok).toBe(true);
    // The runtime sees this Home's own origin, the person's session and the browser's CSRF token.
    expect(sent!.headers).toMatchObject({ authorization: `Bearer ${token}`, origin: ORIGIN, 'x-csrf-token': 'csrf.fixture', 'content-type': 'application/json' });
    expect(JSON.stringify(body)).not.toContain(sent!.body.receipt!);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(r.headers.get('set-cookie')).toBeNull();
  });

  it('is safe to repeat: the same request again presents the same receipt and changes nothing here', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    const rt = runtime(() => ({ json: { results: { member: VALID, email: VALID } } }));
    const handler = route(rt.deps);
    const before = [...e.env.AUTH_CODES.m.keys()].sort();
    await ask(handler, e.env, token);
    await ask(handler, e.env, token);
    expect(rt.sent.map((s) => s.body.receipt)).toEqual([rt.sent[0]!.body.receipt, rt.sent[0]!.body.receipt]);
    expect([...e.env.AUTH_CODES.m.keys()].sort()).toEqual(before);
  });

  it('a new agent’s first request says so to the runtime, with the receipt; only `connect` may (spec 466 L7)', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    const rt = runtime(() => ({ status: 409, json: { error: 'credential_vault_grant_required' } }));
    const kept = [...e.env.AUTH_CODES.m.keys()].sort();
    const r = await ask(route(rt.deps), e.env, token, { action: 'connect', begin: true });
    expect([r.status, await r.json()]).toEqual([409, { error: 'credential_vault_grant_required' }]);
    expect(rt.sent[0]!.body).toEqual({ action: 'connect', types: ['member', 'email'], begin: true,
      receipt: await readMailboxReceipt(e.env.AUTH_CODES, e.env as never, AGENT) });
    expect([...e.env.AUTH_CODES.m.keys()].sort()).toEqual(kept);      // the receipt stays for the request that follows
    for (const bad of [{ action: 'status', begin: true }, { action: 'connect', begin: false }, { action: 'connect', begin: 'yes' }, { begin: true }])
      expect((await ask(route(rt.deps), e.env, token, bad)).status).toBe(400);
    expect(rt.sent).toHaveLength(1);
  });

  it('`status` reads both types and presents no receipt', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    const rt = runtime(() => ({ json: { results: { member: VALID, email: NONE } } }));
    expect((await ask(route(rt.deps), e.env, token, { action: 'status' })).status).toBe(200);
    expect(rt.sent[0]!.body).toEqual({ action: 'status', types: ['member', 'email'] });
  });
});

describe('no receipt', () => {
  it('a passkey sign-in sends no receipt, so the runtime asks the estate for the member credential only', async () => {
    const e = await estate();
    const token = await passkeySession(e.env);
    const rt = runtime(() => ({ json: { results: { member: VALID, email: NONE } } }));
    const r = await ask(route(rt.deps), e.env, token);
    expect(await r.json()).toEqual({ enabled: true, emailOffered: true, results: { member: VALID, email: NONE } });
    expect(rt.sent[0]!.body).toEqual({ action: 'connect', types: ['member', 'email'] });
  });

  it('after 300 seconds the receipt is gone: the same person is asked for nothing but the member credential', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    const rt = runtime(() => ({ json: { results: { member: VALID, email: NONE } } }));
    await ask(route(rt.deps, () => Math.floor(Date.now() / 1000) + 301), e.env, token);
    expect(rt.sent[0]!.body).toEqual({ action: 'connect', types: ['member', 'email'] });
  });

  it('another person’s receipt is never presented: the receipt is read for the session’s own subject', async () => {
    const e = await estate();
    await signInWithEmail(e); // AGENT holds a receipt
    const rt = runtime(() => ({ json: { results: { member: VALID, email: NONE } } }));
    await ask(route(rt.deps), e.env, await passkeySession(e.env));
    expect(rt.sent[0]!.body.receipt).toBeUndefined();
  });

  it('“Verify my email” for a signed-in person leaves a receipt the next request presents', async ({ onTestFinished }) => {
    // Linking an address changes the existing account's login methods. Exercise the
    // real deployment guard using a single canonical block for this passkey agent.
    const { CHAIN_ID, CONTRACTS } = await import('../../src/lib/chain');
    const rpc = 'https://chain.example.test';
    const account = PASSKEY_AGENT.split(':')[2]!;
    const hash = '0x' + '42'.repeat(32);
    const calls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url !== rpc) throw Error('unexpected network request');
      const { id, method, params } = JSON.parse(String(init?.body));
      calls.push(method);
      let result;
      if (method === 'eth_chainId') result = '0x' + CHAIN_ID.toString(16);
      else if (method === 'eth_getBlockByNumber') result = {
        number: '0x8', hash, timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16),
      };
      else if (params[1]?.blockHash === hash && params[1]?.requireCanonical === true) {
        if (method === 'eth_getCode' && params[0] === account) result = '0x6001';
        if (method === 'eth_call' && params[0]?.to === account && params[0]?.data === '0xb0d691fe')
          result = '0x' + CONTRACTS.entryPoint.slice(2).padStart(64, '0');
      }
      if (!result) throw Error('unexpected chain read');
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    onTestFinished(() => { fetchMock.mockRestore(); });
    const e = await estate({ RPC_URL: rpc });
    const token = await passkeySession(e.env);
    const signedIn = (path: string, body: unknown) => new Request(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': '203.0.113.9', authorization: `Bearer ${token}` } });
    expect((await start({ request: signedIn('/connect/email/start', { email: EMAIL }), env: e.env } as never)).status).toBe(200);
    const linked = await verify({ request: signedIn('/connect/email/verify', { email: EMAIL, otp: e.mailed.at(-1)! }), env: e.env } as never);
    expect(await linked.json()).toEqual({ status: 'linked', via: 'email' });
    expect(calls).toEqual(expect.arrayContaining(['eth_getCode', 'eth_call']));
    const rt = runtime(() => ({ json: { results: { member: VALID, email: VALID } } }));
    await ask(route(rt.deps), e.env, token);
    const verdict = await verifyMailboxReceipt(rt.sent[0]!.body.receipt!, { key: e.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: PASSKEY_AGENT, now: Math.floor(Date.now() / 1000) });
    expect(verdict.ok).toBe(true);
  });
});

describe('an issuance that waits for the estate’s status publication', () => {
  it('keeps the receipt for the pending issuance, presents it after it has expired, and drops it once the credential is held', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    let email: Record<string, unknown> = { held: false, pending: true };
    const rt = runtime(() => ({ json: { results: { member: VALID, email } } }));
    const first = await ask(route(rt.deps), e.env, token);
    expect((await first.json() as { results: { email: unknown } }).results.email).toEqual({ held: false, pending: true });
    const receipt = rt.sent[0]!.body.receipt!;
    const waiting = `estate-email-waiting:${AGENT}`;
    expect(JSON.parse(e.env.AUTH_CODES.m.get(waiting)!)).toEqual({ jws: receipt });
    expect(e.env.AUTH_CODES.ttls.get(waiting)).toBe(WAITING_RECEIPT_SECONDS);

    // An hour later the receipt has ended. The same one is still presented, so the issuer can hand over what it signed.
    const later = route(rt.deps, () => Math.floor(Date.now() / 1000) + 3600);
    await ask(later, e.env, token);
    expect(rt.sent[1]!.body.receipt).toBe(receipt);
    expect(e.env.AUTH_CODES.m.has(waiting)).toBe(true);

    email = VALID;
    const done = await ask(later, e.env, token);
    expect((await done.json() as { results: { email: unknown } }).results.email).toEqual(VALID);
    expect(e.env.AUTH_CODES.m.has(waiting)).toBe(false);
    await ask(later, e.env, token);
    expect(rt.sent[3]!.body.receipt).toBeUndefined();
  });

  it('keeps nothing when nothing is pending, and nothing for a request that carried no receipt', async () => {
    const e = await estate();
    const token = await signInWithEmail(e);
    const rt = runtime(() => ({ json: { results: { member: { held: false, pending: true }, email: NONE } } }));
    await ask(route(rt.deps), e.env, token);
    expect([...e.env.AUTH_CODES.m.keys()].filter((k) => k.startsWith('estate-email-waiting:'))).toEqual([]);
    const rt2 = runtime(() => ({ json: { results: { member: VALID, email: { held: false, pending: true } } } }));
    await ask(route(rt2.deps), e.env, await passkeySession(e.env));
    expect([...e.env.AUTH_CODES.m.keys()].filter((k) => k.startsWith('estate-email-waiting:'))).toEqual([]);
  });
});

describe('an estate that does not issue Email Verified', () => {
  it('is off unless the setting says true, and also needs the challenge binding and its pins', async () => {
    const on = (await estate()).env;
    expect(estateEmailOffered(on as never)).toBe(true);
    for (const over of [{ ESTATE_EMAIL_CREDENTIAL: undefined }, { ESTATE_EMAIL_CREDENTIAL: 'false' }, { ESTATE_EMAIL_CREDENTIAL: '1' },
      { MAILBOX_CHALLENGE: undefined }, { MAILBOX_RECEIPT_JWK: undefined }, { MAILBOX_RECEIPT_AUDIENCE: ' ' }])
      expect(estateEmailOffered({ ...on, ...over } as never)).toBe(false);
  });

  it('asks for the member credential alone and reads no receipt, even when one is held', async () => {
    const e = await estate({ ESTATE_EMAIL_CREDENTIAL: undefined });
    const token = await signInWithEmail(e);
    expect(await readMailboxReceipt(e.env.AUTH_CODES, e.env as never, AGENT)).toBeTruthy();
    const rt = runtime(() => ({ json: { results: { member: VALID } } }));
    const r = await ask(route(rt.deps), e.env, token);
    expect(await r.json()).toEqual({ enabled: true, emailOffered: false, results: { member: VALID } });
    expect(rt.sent[0]!.body).toEqual({ action: 'connect', types: ['member'] });
  });

  it('an estate with no issuer at all answers 404 not_configured, exactly as the runtime said it', async () => {
    const e = await estate({ ESTATE_EMAIL_CREDENTIAL: undefined, MAILBOX_CHALLENGE: undefined });
    const rt = runtime(() => ({ status: 404, json: { error: 'not_configured', detail: 'private' } }));
    const r = await ask(route(rt.deps), e.env, await passkeySession(e.env));
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'not_configured' });
  });
});

describe('refusals', () => {
  it('needs a session of this Home, and a command it knows', async () => {
    const e = await estate();
    const rt = runtime(() => ({ json: { results: { member: VALID, email: NONE } } }));
    const handler = route(rt.deps);
    expect((await ask(handler, e.env, null)).status).toBe(401);
    expect((await ask(handler, e.env, 'not.a.session')).status).toBe(401);
    const token = await passkeySession(e.env);
    for (const bad of [{}, { action: 'export' }, { action: 'connect', types: ['email'] }, { action: 'connect', receipt: 'a.b.c' }, []])
      expect((await ask(handler, e.env, token, bad)).status).toBe(400);
    expect(rt.sent).toHaveLength(0);
  });

  it('relays the runtime’s refusal by its word only, and fails closed on a reply that is not a view', async () => {
    const e = await estate();
    const token = await passkeySession(e.env);
    const cases: Array<[number, unknown, number, unknown]> = [
      [403, { error: 'custody_required' }, 403, { error: 'custody_required' }],
      [409, { error: 'credential_vault_grant_required', vault: 'private detail' }, 409, { error: 'credential_vault_grant_required' }],
      [409, { error: 'canonical_home_required', home: 'https://estate.example.test' }, 409, { error: 'canonical_home_required', home: 'https://estate.example.test' }],
      [500, { error: 'Stack: at secret (file.ts:1)' }, 503, { error: 'credential_action_unavailable' }],
      [200, { results: { member: 'yes', email: NONE } }, 503, { error: 'credential_action_unavailable' }],
      [200, { results: { member: VALID } }, 503, { error: 'credential_action_unavailable' }],
    ];
    for (const [status, json, want, body] of cases) {
      const r = await ask(route(runtime(() => ({ status, json })).deps), e.env, token);
      expect(r.status).toBe(want);
      expect(await r.json()).toEqual(body);
    }
    const down = await ask(route({ fetch: (async () => { throw Error('unreachable'); }) as never }), e.env, token);
    expect(down.status).toBe(503);
    expect((await ask(route({ runtime: () => null }), e.env, token)).status).toBe(503);
  });

  it('reports an unbound issuer only as a flag, separately from what the holder has', async () => {
    const e = await estate();
    const results = { member: VALID, email: NONE };
    const rt = runtime(() => ({ json: { results, issuanceUnavailable: true, details: 'private' } }));
    const r = await ask(route(rt.deps), e.env, await passkeySession(e.env));
    expect(await r.json()).toEqual({ enabled: true, emailOffered: true, issuanceUnavailable: true, results });
  });

  it('passes only a view’s own fields to the browser', async () => {
    const e = await estate();
    const rt = runtime(() => ({ json: { results: { member: { ...VALID, credential: 'eyJ.private.jwt', standing: 'made-up' }, email: { held: false, pending: true, receipt: 'x' } } } }));
    const r = await ask(route(rt.deps), e.env, await passkeySession(e.env));
    const { standing: _s, ...rest } = VALID;
    expect(await r.json()).toEqual({ enabled: true, emailOffered: true, results: { member: rest, email: { held: false, pending: true } } });
  });
});
