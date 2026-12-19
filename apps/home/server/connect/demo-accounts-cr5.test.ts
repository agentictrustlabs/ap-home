// Audit 2026-12-02 CR-5 (Home half; P5-1 / P5b-1) — the demo-persona routes: off by default, a session only for a roster
// persona or what its own roster entry custodies, every session marked, the shared secret compared in constant time, a
// system-role persona's key not signing.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { FakeChain } from '../_lib/fake-chain.test-support';
import { generateBrokerKeypair, importJwks, mintAgentSession, verifyAgentSession } from '@agenticprimitives/connect';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { onRequestGet, onRequestPost, onRequestPut } from './demo-accounts';
import { onRequestPost as personaSign } from './persona-sign';
import { onRequestPost as sessionToken } from './session-token';
import { onRequestPost as renewGrant } from '../token';
import * as grantVerification from '../_lib/verify-delegation';
import { getServer } from '../_lib/server-broker';
import { demoPersonaFor, signDigestAsDemoPersona, signTypedDataAsDemoPersona } from '../_lib/demo-custody';
import { isDemoKey } from '../_lib/demo-provenance';
import { verifySession } from '../_lib/home-session';
import { verifyIdTokenForRelyingClient } from '../_lib/person-bearer';
import { demoSubjectAllowed } from '../_lib/demo-subject';
import { CHAIN_ID } from '../../src/lib/chain';
import { resolveOrigin } from '../_lib/origin';

const ALICE = '0x1111111111111111111111111111111111111111';
const ALICE_KEY = `0x${'11'.repeat(32)}` as const;
const ALICE_EOA = privateKeyToAccount(ALICE_KEY).address;
const ALICE_ORG = '0x3333333333333333333333333333333333333333';
const CLERK = '0x4444444444444444444444444444444444444444';
const CLERK_KEY = `0x${'44'.repeat(32)}` as const;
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
  chain.account(ALICE, { custodians: [ALICE_EOA] });
  chain.account(ALICE_ORG, { custodians: [ALICE_EOA] });
  chain.account(CLERK, { custodians: [privateKeyToAccount(CLERK_KEY).address] });
  chain.account(VICTIM, { custodians: ['0x7777777777777777777777777777777777777777'] });
  chain.install();
});
afterEach(() => { vi.unstubAllGlobals(); });
const envOf = (extra: Record<string, unknown> = {}) => ({ ...base, AUTH_CODES: makeKV(), ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true', ...extra }) as never;
const post = (env: never, body: unknown) => onRequestPost({ request: new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env } as never);

describe('demo personas are OFF unless DEMO_PERSONAS_ENABLED=true (audit CR-5)', () => {
  it.each([undefined, 'undeclared', 'production', 'development '])('disables every demo route for stage %s even with both flags on', async (stage) => {
    const env = envOf({ ESTATE_STAGE: stage, DEMO_PERSONA_SYSTEM_SIGNING: 'true' });
    const roster = await onRequestGet({ env } as never);
    expect(roster.status).toBe(404);
    expect(await roster.json()).toMatchObject({ settings: { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false' } });
    expect((await post(env, { handle: 'townclerk', client_id: CLIENT })).status).toBe(404);
    const request = new Request(URL_, { method: 'PUT', headers: { authorization: 'Bearer the-shared-secret' } });
    expect((await onRequestPut({ request, env } as never)).status).toBe(404);
    expect((await personaSign({ request, env } as never)).status).toBe(404);
  });
  it('keys alone enable no route', async () => {
    const env = { ...base, AUTH_CODES: makeKV(), ESTATE_STAGE: 'development' } as never;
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
  it('retains the restored row and returns no session if the app list changes during demo consent', async () => {
    const kv = makeKV();
    const key = `app-grants:${ALICE}`;
    const restored = JSON.stringify([{ clientId: 'restored', restoredRef: 'prior' }]);
    const compareAndSet = vi.fn(async (name: string) => { await kv.put(name, restored); return false; });
    const env = envOf({ AUTH_CODES: { ...kv, compareAndSet } });
    const response = await post(env, { handle: 'alice', client_id: 'ap-church', delegation_template: 'ask-as-me' });
    expect(response.status).toBe(409);
    expect(compareAndSet).toHaveBeenCalledExactlyOnceWith(key, null, expect.any(String));
    expect(await kv.get(key)).toBe(restored);
    const reply = await response.json();
    expect(reply).not.toHaveProperty('homeSession');
    expect(reply).not.toHaveProperty('id_token');
  });
  it('does not drop the oldest grant when a new demo app would exceed capacity', async () => {
    const kv = makeKV();
    const key = `app-grants:${ALICE}`;
    const full = JSON.stringify([...Array.from({ length: 49 }, (_, i) => ({ clientId: String(i) })), { clientId: 'restored', restoredRef: 'prior' }]);
    await kv.put(key, full);
    const env = envOf({ AUTH_CODES: kv });
    expect((await post(env, { handle: 'alice', client_id: 'ap-church', delegation_template: 'ask-as-me' })).status).toBe(409);
    expect(await kv.get(key)).toBe(full);
  });
  it('requires reconciliation before automatic demo consent can replace a restored permission for the same app', async () => {
    const kv = makeKV();
    const key = `app-grants:${ALICE}`;
    const restored = JSON.stringify([{ clientId: 'ap-church', restoredRef: 'prior' }]);
    await kv.put(key, restored);
    const env = envOf({ AUTH_CODES: kv });
    expect((await post(env, { handle: 'alice', client_id: 'ap-church', delegation_template: 'ask-as-me' })).status).toBe(409);
    expect(await kv.get(key)).toBe(restored);
  });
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
  it('requires current personal custody for both the shared signer and persona-sign', async () => {
    const env = envOf();
    const { homeSession } = await (await post(env, { handle: 'alice', client_id: CLIENT })).json() as { homeSession: string };
    const sign = () => personaSign({ request: new Request(URL_, {
      method: 'POST', headers: { authorization: 'Bearer ' + homeSession },
      body: JSON.stringify({ digest: '0x' + 'ab'.repeat(32) }),
    }), env } as never);
    expect((await sign()).status).toBe(200);
    const retired = new FakeChain();
    retired.account(ALICE, { custodians: [VICTIM] });
    retired.install();
    for (const response of [await sign(), await putSign(env, 'Bearer the-shared-secret', 'alice')]) {
      expect(response.status).toBe(403);
      expect(await response.json()).not.toHaveProperty('signature');
    }
  });
  it('a persona flagged systemRole signs nothing unless DEMO_PERSONA_SYSTEM_SIGNING=true', async () => {
    expect((await putSign(envOf(), 'Bearer the-shared-secret', 'townclerk')).status).toBe(403);
    expect((await putSign(envOf({ DEMO_PERSONA_SYSTEM_SIGNING: 'true' }), 'Bearer the-shared-secret', 'townclerk')).status).toBe(200);

    const env = envOf();
    const enabled = envOf({ DEMO_PERSONA_SYSTEM_SIGNING: 'true', AUTH_CODES: (env as { AUTH_CODES: unknown }).AUTH_CODES });
    // A session minted before disabling system signing cannot keep using that privilege.
    const s = (await (await post(enabled, { handle: 'townclerk', client_id: CLIENT })).json()) as { homeSession: string };
    expect(s.homeSession).toBeTruthy();
    const ps = await personaSign({ request: new Request('https://home.test/connect/persona-sign', { method: 'POST', headers: { authorization: `Bearer ${s.homeSession}`, 'content-type': 'application/json' }, body: JSON.stringify({ digest: `0x${'ab'.repeat(32)}` }) }), env } as never);
    expect(ps.status).toBe(403);
  });
});


describe('system-role sign-in and server-side signing', () => {
  it.each([undefined, 'false', 'TRUE', ' true '])('requires an exact opt-in before issuing a session (%s)', async (flag) => {
    const env = envOf({ DEMO_PERSONA_SYSTEM_SIGNING: flag });
    for (const target of [{ handle: 'townclerk' }, { sa: CLERK }, { as: CLERK }, { handle: 'alice', as: CLERK }]) {
      const response = await post(env, { ...target, client_id: CLIENT });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'system_role' });
    }
    const roster = await (await onRequestGet({ env } as never)).json() as { personas: Array<{ sa: string }> };
    expect(roster.personas.map((p) => p.sa)).toEqual([ALICE]);
    expect(isDemoKey(env, privateKeyToAccount(CLERK_KEY as `0x${string}`).address)).toBe(true);
  });

  it('restricts an alias of a system key at both signing boundaries', async () => {
    const env = envOf({ DEMO_PERSONA_KEYS_EXTRA: JSON.stringify({ alternate: { sa: VICTIM, eoaPrivateKey: CLERK_KEY } }) });
    const alias = demoPersonaFor(env, VICTIM)!;
    expect((await post(env, { handle: 'alternate', client_id: CLIENT })).status).toBe(403);
    await expect(signDigestAsDemoPersona(env, alias, '0x00')).rejects.toThrow('demo signing disabled');
    await expect(signTypedDataAsDemoPersona(env, alias, { domain: {}, message: {}, types: {}, primaryType: 'Example' })).rejects.toThrow('demo signing disabled');
  });

  it('rejects a malformed role declaration instead of treating it as an ordinary key', async () => {
    const env = envOf({ DEMO_PERSONA_KEYS: JSON.stringify({ person: { sa: ALICE, eoaPrivateKey: ALICE_KEY, systemRole: 'true' } }) });
    expect((await post(env, { handle: 'person', client_id: CLIENT })).status).toBe(404);
  });
});

describe('session-time custody (spec 448 §D)', () => {
  async function signedIn(as: string) {
    const env = envOf();
    const response = await post(env, { handle: 'alice', as, client_id: CLIENT });
    expect(response.status).toBe(200);
    const { homeSession, id_token } = await response.json() as { homeSession: string; id_token: string };
    const keys = await importJwks((await getServer(env)).jwks);
    const issuer = resolveOrigin(new Request(URL_), env);
    return async (at = env) => ({
      home: (await verifySession(homeSession, { keys, expectedAud: 'demo-sso', expectedIss: issuer }, at)).ok,
      app: await verifyIdTokenForRelyingClient(at, id_token, keys, iss => iss === issuer),
    });
  }

  it('permits the roster person, then rejects both signed tokens after removing demo access', async () => {
    const read = await signedIn(ALICE);
    expect(await read()).toEqual({ home: true, app: ALICE });
    for (const patch of [{ ESTATE_STAGE: 'production' }, { DEMO_PERSONAS_ENABLED: 'false' }, { DEMO_PERSONA_KEYS: '{}' }]) {
      expect(await read(envOf(patch))).toEqual({ home: false, app: null });
    }
  });

  it('rechecks the chartered account even when the original roster still lists it', async () => {
    const read = await signedIn(ALICE_ORG);
    expect(await read()).toEqual({ home: true, app: ALICE_ORG });
    const changed = new FakeChain();
    changed.account(ALICE, { custodians: [ALICE_EOA] });
    changed.account(ALICE_ORG, { custodians: [VICTIM] });
    changed.install();
    expect(await read()).toEqual({ home: false, app: null });
  });

  it('rechecks the key when a still-valid organization delegation is used for silent renewal', async () => {
    const env = envOf();
    const signedIn = await post(env, { handle: 'alice', as: ALICE_ORG, client_id: CLIENT });
    const { delegation } = await signedIn.json() as { delegation: unknown };
    const { keys } = await (env as { AUTH_CODES: ReturnType<typeof makeKV> }).AUTH_CODES.list();
    const digest = keys.find(k => k.name.startsWith('oidc-deleg:'))!.name.slice('oidc-deleg:'.length) as `0x${string}`;
    // Hold the grant verifier positive to isolate personal-key eligibility.
    const grant = vi.spyOn(grantVerification, 'verifyDelegation').mockResolvedValue({ ok: true, digest });
    const renew = () => renewGrant({ env, request: new Request('https://home.test/token', {
      method: 'POST', body: JSON.stringify({ client_id: CLIENT, grant_type: 'delegation', delegation }),
    }) } as never);
    try {
      const renewed = await renew();
      expect(renewed.status).toBe(200);
      const { id_token } = await renewed.json() as { id_token: string };
      expect(JSON.parse(Buffer.from(id_token.split('.')[1]!, 'base64url').toString()).demo_custodian).toBe(ALICE_EOA.toLowerCase());
      const changed = new FakeChain();
      changed.account(ALICE, { custodians: [VICTIM] });
      changed.account(ALICE_ORG, { custodians: [ALICE_EOA] });
      changed.install();
      const refused = await renew();
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'demo_custody_unverified' });
    } finally {
      grant.mockRestore();
    }
  });

  it.each(['retired', 'unreadable'])('refuses personal and organization access when the personal key is %s', async (state) => {
    const env = envOf();
    const me = await signedIn(ALICE);
    const org = await signedIn(ALICE_ORG);
    expect(await me()).toEqual({ home: true, app: ALICE });
    expect(await org()).toEqual({ home: true, app: ALICE_ORG });
    const changed = new FakeChain();
    if (state === 'retired') changed.account(ALICE, { custodians: [VICTIM] });
    changed.account(ALICE_ORG, { custodians: [ALICE_EOA] });
    changed.install();
    expect(await me()).toEqual({ home: false, app: null });
    expect(await org()).toEqual({ home: false, app: null });
    for (const target of [{ handle: 'alice' }, { sa: ALICE }, { as: ALICE }, { handle: 'alice', as: ALICE_ORG }]) {
      const response = await post(env, { ...target, client_id: CLIENT });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'demo_custody_unverified' });
    }
    expect((await post(env, { as: ALICE_ORG, client_id: CLIENT })).status).toBe(404);
  });

  it('keeps the original demo custodian bound through token renewal and rejects it after roster rotation', async () => {
    const old = envOf();
    const client_id = 'family-field';
    const exchange = (token: string, env = old) => sessionToken({ request: new Request(URL_, {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ client_id }),
    }), env } as never);
    const { homeSession, id_token } = await (await post(old, { handle: 'alice', client_id })).json() as { homeSession: string; id_token: string };
    const keys = await importJwks((await getServer(old)).jwks);
    const issuedByHome = (iss: string) => iss === resolveOrigin(new Request(URL_), old);
    const ids = [id_token];
    for (const bearer of [homeSession, id_token]) {
      const renewal = await exchange(bearer);
      expect(renewal.status).toBe(200);
      ids.push(((await renewal.json()) as { id_token: string }).id_token);
    }
    for (const id of ids) {
      expect(await verifyIdTokenForRelyingClient(old, id, keys, issuedByHome)).toEqual(ALICE);
    }
    const fresh = generatePrivateKey();
    const updated = envOf({ DEMO_PERSONA_KEYS: JSON.stringify({ alice: { sa: ALICE, eoaPrivateKey: fresh } }) });
    const changed = new FakeChain();
    changed.account(ALICE, { custodians: [privateKeyToAccount(fresh).address] });
    changed.install();
    for (const id of ids) {
      expect(await verifyIdTokenForRelyingClient(updated, id, keys, issuedByHome)).toBeNull();
      expect((await exchange(id, updated)).status).toBe(401);
    }
    expect((await exchange(homeSession, updated)).status).toBe(401);
    const replacement = await post(updated, { handle: 'alice', client_id });
    expect(replacement.status).toBe(200);
    const renewed = await replacement.json() as { id_token: string };
    expect(await verifyIdTokenForRelyingClient(updated, renewed.id_token, keys, issuedByHome)).toEqual(ALICE);
  });

  it('does not use a demo key merely because an ordinary session names the same account', async () => {
    const env = envOf();
    const { signer } = await getServer(env);
    const session = await mintAgentSession({
      sub: `eip155:${CHAIN_ID}:${ALICE}` as Parameters<typeof mintAgentSession>[0]['sub'],
      principal: { kind: 'siwe-eoa', id: VICTIM, role: 'custody-grade', assurance: 'onchain-confirmed' },
      assurance: 'onchain-confirmed', aud: 'demo-sso', iss: resolveOrigin(new Request(URL_), env), ttlSeconds: 60,
    }, signer);
    const request = new Request('https://home.test/connect/persona-sign', {
      method: 'POST', headers: { authorization: 'Bearer ' + session }, body: JSON.stringify({ digest: '0x' + 'aa'.repeat(32) }),
    });
    const response = await personaSign({ request, env } as never);
    expect(await response.json()).toEqual({ ok: true, persona: false });
  });

  it('requires the signed session credential and the exact chain, and preserves ordinary non-demo subjects', async () => {
    const env = envOf();
    const sub = `eip155:${CHAIN_ID}:${ALICE}`;
    const principal = { kind: 'siwe-eoa', madeBy: 'demo-persona', id: privateKeyToAccount(ALICE_KEY as `0x${string}`).address };
    expect(await demoSubjectAllowed(env, { principal, sub }, 'session')).toBe(true);
    expect(await demoSubjectAllowed(env, { principal, sub: `eip155:${CHAIN_ID + 1}:${ALICE}` }, 'session')).toBe(false);
    expect(await demoSubjectAllowed(env, { principal: { ...principal, id: VICTIM }, sub }, 'session')).toBe(false);
    expect(await demoSubjectAllowed(env, { principal: { ...principal, madeBy: undefined }, sub }, 'session')).toBe(false);
    expect(await demoSubjectAllowed(env, { sub, canonical_agent_id: VICTIM, made_by: 'demo-persona' }, 'id-token')).toBe(false);
    expect(await demoSubjectAllowed(env, { sub, made_by: 'demo-persona', demo_custodian: '' }, 'id-token')).toBe(false);
    expect(await demoSubjectAllowed(env, { sub, made_by: 'demo-persona', demo_custodian: VICTIM }, 'id-token')).toBe(false);
    expect(await demoSubjectAllowed(env, { sub, made_by: 'demo-persona' }, 'id-token')).toBe(true);
    new FakeChain().install();
    expect(await demoSubjectAllowed(env, { sub, made_by: 'demo-persona' }, 'id-token')).toBe(false);
    expect(await demoSubjectAllowed(env, { principal: { kind: 'siwe-eoa', id: VICTIM }, sub }, 'session')).toBe(true);
  });
});
