// Spec 448 §D — demo personas keep doing on a development estate everything they do today, decided by the CHAIN:
// `demo-signin as=<account>` is allowed when the account is the persona or the persona's key custodies it on chain
// (no roster edit for anything a persona charters; the roster's `custodies` is a display hint, never the authority);
// a demo-made session for such an account can have the persona's key sign for it; every token a demo key
// authenticated carries the mark; the picker lists only what the sign-in would accept.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair, importJwks, verifyAgentSession, verifyIdToken } from '@agenticprimitives/connect';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress, type Hex } from 'viem';
import { onRequestPost as demoSignin } from './demo-accounts';
import { onRequestPost as personaSign } from './persona-sign';
import { onRequestPost as sessionToken } from './session-token';
import { onRequestGet as demoSelves } from './demo-selves';
import { getServer } from '../_lib/server-broker';
import { resolveOrigin } from '../_lib/origin';
import { FakeChain } from '../_lib/fake-chain.test-support';

const ALICE = '0x1111111111111111111111111111111111111111';
const ALICE_KEY = `0x${'11'.repeat(32)}` as Hex;
const ALICE_EOA = privateKeyToAccount(ALICE_KEY).address;
const CHARTERED_ORG = '0x3333333333333333333333333333333333333333'; // chartered by alice after the roster was written
const TREASURY = '0x5555555555555555555555555555555555555555';
const HINT_ONLY = '0x6666666666666666666666666666666666666666'; // listed in alice's roster `custodies`, not custodied on chain
const STRANGER = '0x9999999999999999999999999999999999999999';
const CLIENT = 'coach-assist-ws';
const URL_ = 'https://home.test/connect/demo-signin';

function makeKV() {
  const m = new Map<string, string>();
  return {
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list({ prefix = '' }: { prefix?: string } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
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
    ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true',
    DEMO_PERSONA_SYSTEM_SIGNING: 'true',
    DEMO_PERSONA_KEYS: JSON.stringify({ alice: { sa: ALICE, eoaPrivateKey: ALICE_KEY, name: 'Alice', custodies: [{ sa: HINT_ONLY, name: 'Hinted Org' }] } }),
  };
});
beforeEach(() => {
  const chain = new FakeChain();
  chain.account(ALICE, { custodians: [ALICE_EOA] });
  chain.account(CHARTERED_ORG, { custodians: [ALICE_EOA] });
  chain.account(TREASURY, { custodians: [ALICE_EOA] });
  chain.account(HINT_ONLY, { custodians: ['0x7777777777777777777777777777777777777777'] });
  chain.account(STRANGER, { custodians: ['0x7777777777777777777777777777777777777777'] });
  chain.install();
});
afterEach(() => { vi.unstubAllGlobals(); });

const envOf = () => ({ ...base, AUTH_CODES: makeKV() }) as never;
const signin = (env: never, body: unknown) => demoSignin({ request: new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env } as never);
const payloadOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;

describe('demo-signin as=<account> is decided by on-chain custody (spec 448 §D)', () => {
  it('a chartered organization and a treasury the persona\'s key custodies need no roster edit', async () => {
    for (const account of [CHARTERED_ORG, TREASURY]) {
      const r = await signin(envOf(), { handle: 'alice', as: account, client_id: CLIENT });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { agent: string }).agent.toLowerCase()).toBe(account);
    }
    // the session seam (`as` with no handle) finds the custodian persona on chain too
    expect((await signin(envOf(), { as: CHARTERED_ORG, client_id: CLIENT })).status).toBe(200);
  });

  it('the roster\'s `custodies` is a display hint: listed but not custodied on chain is refused', async () => {
    const r = await signin(envOf(), { handle: 'alice', as: HINT_ONLY, client_id: CLIENT });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { homeSession?: string }).homeSession).toBeUndefined();
    expect((await signin(envOf(), { as: HINT_ONLY, client_id: CLIENT })).status).toBe(404);
  });

  it('negative twin: the persona cannot sign in as an account its key does not custody', async () => {
    expect((await signin(envOf(), { handle: 'alice', as: STRANGER, client_id: CLIENT })).status).toBe(403);
    expect((await signin(envOf(), { as: STRANGER, client_id: CLIENT })).status).toBe(404);
  });
});

describe('a demo-made session for a custodied account can have the persona\'s key sign for it (spec 448 §D)', () => {
  it('persona-sign signs for an organization session with the key that custodies it', async () => {
    const env = envOf();
    const s = (await (await signin(env, { handle: 'alice', as: CHARTERED_ORG, client_id: CLIENT })).json()) as { homeSession: string };
    const digest = `0x${'ab'.repeat(32)}` as Hex;
    const r = await personaSign({ request: new Request('https://home.test/connect/persona-sign', { method: 'POST', headers: { authorization: `Bearer ${s.homeSession}`, 'content-type': 'application/json' }, body: JSON.stringify({ digest }) }), env } as never);
    expect(r.status).toBe(200);
    const b = (await r.json()) as { signature: Hex; persona: boolean };
    expect(b.persona).toBe(true);
    expect(await recoverMessageAddress({ message: { raw: digest }, signature: b.signature })).toBe(ALICE_EOA);
  });
});

describe('demo provenance on every token a demo key authenticated (spec 448 rule 3)', () => {
  it('the relying app\'s id_token minted beside a demo session carries made_by', async () => {
    const env = envOf();
    const b = (await (await signin(env, { handle: 'alice', client_id: CLIENT })).json()) as { id_token: string; homeSession: string };
    expect(payloadOf(b.id_token).made_by).toBe('demo-persona');
    // and it still verifies as an id_token (same header, same signature scheme)
    const { jwks } = await getServer(env);
    const v = await verifyIdToken(b.id_token, { keys: await importJwks(jwks), expectedAud: CLIENT, expectedIss: resolveOrigin(new Request(URL_), env), expectedNonce: null });
    expect((v as { ok: boolean }).ok).toBe(true);
  });

  it('an id_token minted from a demo session at /connect/session-token carries made_by', async () => {
    const env = envOf();
    const s = (await (await signin(env, { handle: 'alice', client_id: CLIENT })).json()) as { homeSession: string };
    const r = await sessionToken({ request: new Request('https://home.test/connect/session-token', { method: 'POST', headers: { authorization: `Bearer ${s.homeSession}`, 'content-type': 'application/json' }, body: JSON.stringify({ client_id: CLIENT }) }), env } as never);
    expect(r.status).toBe(200);
    expect(payloadOf(((await r.json()) as { id_token: string }).id_token).made_by).toBe('demo-persona');
  });

  it('the Home session for a custodied organization is marked and names the persona key', async () => {
    const env = envOf();
    const s = (await (await signin(env, { handle: 'alice', as: TREASURY, client_id: CLIENT })).json()) as { homeSession: string };
    const { jwks } = await getServer(env);
    const v = await verifyAgentSession(s.homeSession, { keys: await importJwks(jwks), expectedAud: 'demo-sso', expectedIss: resolveOrigin(new Request(URL_), env) });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.session.principal).toMatchObject({ kind: 'siwe-eoa', id: ALICE_EOA, madeBy: 'demo-persona' });
  });
});

describe('the demo picker lists only what the sign-in would accept (audit CR-5 review)', () => {
  it('a KV-only self whose custody is not on chain is not offered', async () => {
    const env = envOf() as unknown as { AUTH_CODES: ReturnType<typeof makeKV> };
    await env.AUTH_CODES.put(`related:${ALICE}:${CHARTERED_ORG}`, JSON.stringify({ kind: 'person', relationship: 'self', orgName: 'Trail Alice' }));
    await env.AUTH_CODES.put(`related:${ALICE}:${STRANGER}`, JSON.stringify({ kind: 'person', relationship: 'self', orgName: 'Old KV self' }));
    const r = await demoSelves({ request: new Request('https://home.test/connect/demo-selves?handle=alice'), env } as never);
    const b = (await r.json()) as { selves: { sa: string }[] };
    expect(b.selves.map((x) => x.sa)).toEqual([CHARTERED_ORG]);
  });
});
