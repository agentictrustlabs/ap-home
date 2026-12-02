// Audit 2026-12-02 CR-5 (Home half; P5-1 / P5b-1) — the demo-persona routes: off by default, a session only for a roster
// persona or what its own roster entry custodies, every session marked, the shared secret compared in constant time, a
// system-role persona's key not signing.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { FakeChain } from '../_lib/fake-chain.test-support';
import { generateBrokerKeypair, importJwks, verifyAgentSession } from '@agenticprimitives/connect';
import { privateKeyToAccount } from 'viem/accounts';
import { onRequestGet, onRequestPost, onRequestPut } from './demo-accounts';
import { onRequestPost as personaSign } from './persona-sign';
import { getServer } from '../_lib/server-broker';
import { resolveOrigin } from '../_lib/origin';

const ALICE = '0x1111111111111111111111111111111111111111';
const ALICE_KEY = `0x${'11'.repeat(32)}`;
const ALICE_ORG = '0x3333333333333333333333333333333333333333';
const CLERK = '0x4444444444444444444444444444444444444444';
const CLERK_KEY = `0x${'44'.repeat(32)}`;
const VICTIM = '0x9999999999999999999999999999999999999999';
const CLIENT = 'coach-assist-ws';
const URL_ = 'https://home.test/connect/demo-signin';

function makeKV() {
  const m = new Map<string, string>();
  return {
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

let base: Record<string, unknown>;
beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  base = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    BROKER_KID: 'test-broker',
    DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://chain.test',
    DEMO_SIGNER_SECRET: 'the-shared-secret',
    DEMO_PERSONA_KEYS: JSON.stringify({
      alice: { sa: ALICE, eoaPrivateKey: ALICE_KEY, name: 'Alice', custodies: [{ sa: ALICE_ORG, name: 'Alice Org' }] },
      townclerk: { sa: CLERK, eoaPrivateKey: CLERK_KEY, name: 'Town Clerk', systemRole: true },
    }),
  };
});
// The chain: alice's key custodies her organization; nobody here custodies the victim (spec 448 §D — `as` is decided by
// on-chain custody, read at sign-in).
beforeEach(() => {
  const chain = new FakeChain();
  chain.account(ALICE_ORG, { custodians: [privateKeyToAccount(ALICE_KEY as `0x${string}`).address] });
  chain.account(VICTIM, { custodians: ['0x7777777777777777777777777777777777777777'] });
  chain.install();
});
afterEach(() => { vi.unstubAllGlobals(); });
const envOf = (extra: Record<string, unknown> = {}) => ({ ...base, AUTH_CODES: makeKV(), DEMO_PERSONAS_ENABLED: 'true', ...extra }) as never;
const post = (env: never, body: unknown) => onRequestPost({ request: new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env } as never);

describe('demo personas are OFF unless DEMO_PERSONAS_ENABLED=true (audit CR-5)', () => {
  it('keys alone enable no route', async () => {
    const env = { ...base, AUTH_CODES: makeKV() } as never;
    expect((await onRequestGet({ env } as never)).status).toBe(404);
    expect((await post(env, { handle: 'alice', client_id: CLIENT })).status).toBe(404);
    const put = await onRequestPut({ request: new Request(URL_, { method: 'PUT', headers: { authorization: 'Bearer the-shared-secret' }, body: JSON.stringify({ handle: 'alice', digest: `0x${'ab'.repeat(32)}` }) }), env } as never);
    expect(put.status).toBe(404);
    const ps = await personaSign({ request: new Request('https://home.test/connect/persona-sign', { method: 'POST', headers: { authorization: 'Bearer x' } }), env } as never);
    expect(ps.status).toBe(404);
  });
  it('"1" or "yes" is not "true"', async () => {
    expect((await onRequestGet({ env: envOf({ DEMO_PERSONAS_ENABLED: '1' }) } as never)).status).toBe(404);
  });
  it('" true " and "TRUE" are not "true" — the match is exact, untrimmed (spec 448 §D)', async () => {
    expect((await onRequestGet({ env: envOf({ DEMO_PERSONAS_ENABLED: ' true ' }) } as never)).status).toBe(404);
    expect((await onRequestGet({ env: envOf({ DEMO_PERSONAS_ENABLED: 'TRUE' }) } as never)).status).toBe(404);
    expect((await onRequestGet({ env: envOf({ DEMO_PERSONAS_ENABLED: 'true' }) } as never)).status).toBe(200);
  });
});

describe('demo-signin mints only for a roster persona or what its key custodies on chain (audit CR-5, spec 448 §D)', () => {
  it('a self link written in the Home does not make a non-roster address signable (the P5-1 chain)', async () => {
    const env = envOf();
    // Step 2 of the forgery wrote exactly this record through /connect/related-orgs.
    await (env as { AUTH_CODES: ReturnType<typeof makeKV> }).AUTH_CODES.put(`related:${ALICE}:${VICTIM}`, JSON.stringify({ orgAgent: VICTIM, kind: 'person', relationship: 'self' }));
    const r = await post(env, { handle: 'alice', as: VICTIM, client_id: CLIENT });
    expect(r.status).toBe(403);
    const b = (await r.json()) as { homeSession?: string; id_token?: string };
    expect(b.homeSession).toBeUndefined();
    expect(b.id_token).toBeUndefined();
    // The session seam (`as` with no custodian) finds no roster persona that custodies the victim either.
    expect((await post(env, { as: VICTIM, client_id: CLIENT })).status).toBe(404);
  });

  it('an agent the persona\'s key custodies on chain is signable, and the session is marked', async () => {
    const env = envOf();
    const r = await post(env, { handle: 'alice', as: ALICE_ORG, client_id: CLIENT });
    expect(r.status).toBe(200);
    const b = (await r.json()) as { sub: string; homeSession: string };
    expect(b.sub.toLowerCase().endsWith(ALICE_ORG)).toBe(true);
    const { jwks } = await getServer(env as never);
    const v = await verifyAgentSession(b.homeSession, { keys: await importJwks(jwks), expectedAud: 'demo-sso', expectedIss: resolveOrigin(new Request(URL_), env as never) });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect((v.session.principal as { madeBy?: string }).madeBy).toBe('demo-persona');
      expect(v.session.principal.id).toBe(privateKeyToAccount(ALICE_KEY as `0x${string}`).address);
    }
    // The seam resolves the same agent on chain.
    expect((await post(env, { as: ALICE_ORG, client_id: CLIENT })).status).toBe(200);
  });

  it('the persona itself still signs in, marked', async () => {
    const r = await post(envOf(), { handle: 'alice', client_id: CLIENT });
    expect(r.status).toBe(200);
    const payload = JSON.parse(Buffer.from(((await r.json()) as { homeSession: string }).homeSession.split('.')[1]!, 'base64url').toString()) as { principal: { madeBy?: string } };
    expect(payload.principal.madeBy).toBe('demo-persona');
  });
});

describe('demo-sign / persona-sign (audit CR-5)', () => {
  const putSign = (env: never, auth: string, handle: string) =>
    onRequestPut({ request: new Request(URL_, { method: 'PUT', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ handle, digest: `0x${'ab'.repeat(32)}` }) }), env } as never);
  it('a wrong secret is refused; the right one signs', async () => {
    const env = envOf();
    expect((await putSign(env, 'Bearer the-shared-secreT', 'alice')).status).toBe(401);
    expect((await putSign(env, 'Bearer the-shared-secret', 'alice')).status).toBe(200);
  });
  it('a persona flagged systemRole signs nothing unless DEMO_PERSONA_SYSTEM_SIGNING=true', async () => {
    expect((await putSign(envOf(), 'Bearer the-shared-secret', 'townclerk')).status).toBe(403);
    expect((await putSign(envOf({ DEMO_PERSONA_SYSTEM_SIGNING: 'true' }), 'Bearer the-shared-secret', 'townclerk')).status).toBe(200);

    const env = envOf();
    const s = (await (await post(env, { handle: 'townclerk', client_id: CLIENT })).json()) as { homeSession: string };
    const ps = await personaSign({ request: new Request('https://home.test/connect/persona-sign', { method: 'POST', headers: { authorization: `Bearer ${s.homeSession}`, 'content-type': 'application/json' }, body: JSON.stringify({ digest: `0x${'ab'.repeat(32)}` }) }), env } as never);
    expect(ps.status).toBe(403);
  });
});
