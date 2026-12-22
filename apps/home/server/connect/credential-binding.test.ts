// Audit 2026-12-02 CR-5 / H-15 review, blocking concern 1 — A SESSION NAMES THE CREDENTIAL THAT SIGNED. The issuers used
// to verify a signature against the login account and then copy a SEPARATELY SUPPLIED `credentialIdDigest` into the
// signed principal; the custody helper then trusted it. These tests run the REAL issuers, the REAL session verifier
// and the REAL custody helper (`sessionCustodies`) against an in-memory chain (fake-chain.test-support.ts) — only the
// naming registry's reads (name → agent, the owner's declared type) are stubbed, and DNS says "no such domain".
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { encodeWebAuthnSignature } from '@agenticprimitives/agent-account';
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { FakeChain } from '../_lib/fake-chain.test-support';
import { getServer } from '../_lib/server-broker';
import { resolveOrigin } from '../_lib/origin';
import { candidateCredentials } from '../_lib/signing-credential';
import { sessionCustodies } from '../_lib/session-custody';

const ATTACKER = '0x1111111111111111111111111111111111111111';
const ATTACKER_KEY = `0x${'a1'.repeat(32)}` as Hex;
const ATTACKER_EOA = privateKeyToAccount(ATTACKER_KEY).address;
const VICTIM = '0x9999999999999999999999999999999999999999';
const VICTIM_PASSKEY = `0x${'77'.repeat(32)}` as Hex; // public: PasskeyAdded is an on-chain event
const OWN_PASSKEY = `0x${'55'.repeat(32)}` as Hex;
const DEMO = '0x2222222222222222222222222222222222222222';
const DEMO_KEY = `0x${'d2'.repeat(32)}` as Hex;
const HOME = 'https://home.test';

const names = new Map<string, string>();
vi.mock('@agenticprimitives/agent-naming', async (orig) => ({
  ...(await orig<typeof import('@agenticprimitives/agent-naming')>()),
  AgentNamingClient: class {
    async resolveName(n: string) { return names.get(n) ?? null; }
    async readDerivedType() { return { agentType: 'person', serviceRole: null, agentSubtype: null, agentKind: null }; }
  },
}));

import { onRequestPost as stepup } from './stepup';
import { onRequestPost as withName } from './with-name';
import { onRequestPost as passkeySignIn } from './passkey';
import { onRequestPost as namingTicket } from './naming-ticket';
import { recordCredentialFacet } from '../../src/lib/kv-indexer';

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
let chain: FakeChain;
beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  base = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    BROKER_KID: 'test-broker', DEMO_SSO_AUD: 'demo-sso', RPC_URL: 'http://chain.test',
    NAMING_GATE_PRIVATE_KEY: `0x${'42'.repeat(32)}`,
    ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true',
    DEMO_PERSONA_KEYS: JSON.stringify({ dana: { sa: DEMO, eoaPrivateKey: DEMO_KEY, name: 'Dana' } }),
  };
});
beforeEach(() => {
  chain = new FakeChain();
  chain.account(ATTACKER, { custodians: [ATTACKER_EOA], passkeys: [OWN_PASSKEY] });
  chain.account(VICTIM, { passkeys: [VICTIM_PASSKEY] });
  chain.account(DEMO, { custodians: [privateKeyToAccount(DEMO_KEY).address] });
  names.clear(); names.set('attacker.me', ATTACKER); names.set('dana.me', DEMO);
  chain.install({ other: async () => new Response(JSON.stringify({ Status: 3 }), { headers: { 'content-type': 'application/dns-json' } }) });
});
afterEach(() => { vi.unstubAllGlobals(); });

const envOf = () => ({ ...base, AUTH_CODES: makeKV() }) as never;
const post = (fn: (c: never) => Promise<Response>, path: string, env: never, body: unknown, auth?: string) =>
  fn({ request: new Request(`${HOME}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) }), env } as never);
const principalOf = (jwt: string) => (JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()) as { principal: { kind: string; id: string; madeBy?: string } }).principal;

async function loginSession(env: never, sa: string, principal: Record<string, string>) {
  const { signer } = await getServer(env);
  return mintAgentSession({ sub: `eip155:34348:${sa}` as never, principal: principal as never, assurance: 'onchain-confirmed', aud: 'demo-sso', iss: resolveOrigin(new Request(HOME), env), ttlSeconds: 3600 }, signer);
}
async function challenge(env: { AUTH_CODES: ReturnType<typeof makeKV> }): Promise<Hex> {
  const c = `0x${crypto.getRandomValues(new Uint8Array(32)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '')}` as Hex;
  await env.AUTH_CODES.put(`pkchallenge:${c}`, '1');
  return c;
}
const webauthn = (digest: Hex) => encodeWebAuthnSignature({ authenticatorData: '0x00', clientDataJSON: '{}', challengeIndex: 0n, typeIndex: 0n, r: 1n, s: 1n, credentialIdDigest: digest });

describe('the signing credential is read from the signature (audit CR-5 / H-15 review)', () => {
  it('ECDSA yields the signer EOA; a WebAuthn assertion yields its passkey id; an approved-hash sentinel yields nothing', async () => {
    const h = `0x${'12'.repeat(32)}` as Hex;
    const ecdsa = await privateKeyToAccount(ATTACKER_KEY).signMessage({ message: { raw: h } });
    expect((await candidateCredentials(h, ecdsa)).some((c) => c.kind === 'eoa' && c.address === ATTACKER_EOA.toLowerCase())).toBe(true);
    expect(await candidateCredentials(h, webauthn(VICTIM_PASSKEY))).toEqual([{ kind: 'passkey', digest: VICTIM_PASSKEY }]);
    expect(await candidateCredentials(h, '0x03')).toEqual([]);
  });
});

describe('step-up and with-name: a supplied passkey id is never the session\'s credential', () => {
  it('the attacker\'s own EOA signature beside the victim\'s passkey id names the EOA — and custodies nothing of the victim', async () => {
    const env = envOf();
    const google = await loginSession(env, ATTACKER, { kind: 'oidc', id: 'g-1', assurance: 'asserted', role: 'login-grade' });
    const c = await challenge(env as never);
    const signature = await privateKeyToAccount(ATTACKER_KEY).signMessage({ message: { raw: c } });
    const r = await post(stepup as never, '/connect/stepup', env, { googleToken: google, kind: 'passkey', aud: 'demo-sso', credentialIdDigest: VICTIM_PASSKEY, challenge: c, signature });
    expect(r.status).toBe(200);
    const token = ((await r.json()) as { token: string }).token;
    expect(principalOf(token)).toMatchObject({ kind: 'siwe-eoa', id: ATTACKER_EOA.toLowerCase() });
    const { verifySession } = await import('../_lib/home-session');
    const { jwks } = await getServer(env);
    const { importJwks } = await import('@agenticprimitives/connect');
    const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: 'demo-sso', expectedIss: resolveOrigin(new Request(HOME), env) }, env as import('../_lib/server-broker').Env);
    expect(v.ok).toBe(true);
    if (v.ok) expect(await sessionCustodies(env as never, v.session, token, HOME, VICTIM)).toBe(false);
  });

  it('with-name refuses a WebAuthn assertion whose passkey is not the one named', async () => {
    const env = envOf();
    const c = await challenge(env as never);
    const r = await post(withName as never, '/connect/with-name', env, { name: 'attacker.me', kind: 'passkey', aud: 'demo-sso', credentialIdDigest: VICTIM_PASSKEY, challenge: c, signature: webauthn(OWN_PASSKEY) });
    expect(r.status).toBe(401);
  });

  it('with-name names the passkey that signed', async () => {
    const env = envOf();
    const c = await challenge(env as never);
    const r = await post(withName as never, '/connect/with-name', env, { name: 'attacker.me', kind: 'passkey', aud: 'demo-sso', credentialIdDigest: OWN_PASSKEY, challenge: c, signature: webauthn(OWN_PASSKEY) });
    expect(r.status).toBe(200);
    expect(principalOf(((await r.json()) as { token: string }).token)).toMatchObject({ kind: 'passkey', id: OWN_PASSKEY });
  });

  it('a demo persona\'s key signing at with-name yields a MARKED session (spec 448 rule 3)', async () => {
    const env = envOf();
    const c = await challenge(env as never);
    const signature = await privateKeyToAccount(DEMO_KEY).signMessage({ message: { raw: c } });
    const r = await post(withName as never, '/connect/with-name', env, { name: 'dana.me', kind: 'passkey', aud: 'demo-sso', credentialIdDigest: VICTIM_PASSKEY, challenge: c, signature });
    expect(r.status).toBe(200);
    expect(principalOf(((await r.json()) as { token: string }).token)).toMatchObject({ kind: 'siwe-eoa', madeBy: 'demo-persona' });
  });
});

describe('passkey sign-in: the named passkey must be the one that signed', () => {
  it('another custodian\'s ECDSA signature beside a passkey id the account holds is refused', async () => {
    const env = envOf();
    await recordCredentialFacet((env as unknown as { AUTH_CODES: never }).AUTH_CODES, { kind: 'passkey', id: OWN_PASSKEY } as never, `eip155:34348:${ATTACKER}` as never);
    const c = await challenge(env as never);
    const signature = await privateKeyToAccount(ATTACKER_KEY).signMessage({ message: { raw: c } });
    const r = await post(passkeySignIn as never, '/connect/passkey', env, { credentialIdDigest: OWN_PASSKEY, pubKeyX: '1', pubKeyY: '1', challenge: c, signature, aud: 'demo-sso' });
    expect(r.status).toBe(401);
    const c2 = await challenge(env as never);
    const ok = await post(passkeySignIn as never, '/connect/passkey', env, { credentialIdDigest: OWN_PASSKEY, pubKeyX: '1', pubKeyY: '1', challenge: c2, signature: webauthn(OWN_PASSKEY), aud: 'demo-sso' });
    expect(ok.status).toBe(200);
  });
});

describe('naming ticket: custody is asked of the session\'s credential, for its own agent too (audit H-15 review)', () => {
  const ticket = (env: never, session: string, owner: string) => post(namingTicket as never, '/connect/naming-ticket', env, { label: 'zqxwvlabel', tld: 'me', owner, payer: owner }, session);

  it('the step-up forgery above gets no ticket naming the victim (real verifier, real custody read)', async () => {
    const env = envOf();
    const google = await loginSession(env, ATTACKER, { kind: 'oidc', id: 'g-1', assurance: 'asserted', role: 'login-grade' });
    const c = await challenge(env as never);
    const signature = await privateKeyToAccount(ATTACKER_KEY).signMessage({ message: { raw: c } });
    const token = ((await (await post(stepup as never, '/connect/stepup', env, { googleToken: google, kind: 'passkey', aud: 'demo-sso', credentialIdDigest: VICTIM_PASSKEY, challenge: c, signature })).json()) as { token: string }).token;
    expect((await ticket(env, token, VICTIM)).status).toBe(403);
    expect((await ticket(env, token, ATTACKER)).status).toBe(200); // its own agent, which its EOA custodies
  });

  it('a login-grade session gets no ticket for its own agent', async () => {
    const env = envOf();
    const login = await loginSession(env, ATTACKER, { kind: 'oidc', id: 'g-1', assurance: 'asserted', role: 'login-grade' });
    expect((await ticket(env, login, ATTACKER)).status).toBe(403);
  });

  it('a credential since removed from the account gets no ticket for it', async () => {
    const env = envOf();
    const s = await loginSession(env, ATTACKER, { kind: 'siwe-eoa', id: ATTACKER_EOA, assurance: 'onchain-confirmed', role: 'custody-grade' });
    expect((await ticket(env, s, ATTACKER)).status).toBe(200);
    chain.accounts.get(ATTACKER)!.custodians.clear();
    expect((await ticket(env, s, ATTACKER)).status).toBe(403);
  });
});

describe('linked passkey sign-in from a clean browser', () => {
  const open = async (env: never, proof: Hex) => post(passkeySignIn as never, '/connect/passkey', env,
    { linkedOnly: true, aud: 'demo-sso', credentialIdDigest: OWN_PASSKEY, challenge: proof, signature: webauthn(OWN_PASSKEY) });
  const link = (env: { AUTH_CODES: never }, subject: string) =>
    recordCredentialFacet(env.AUTH_CODES, { kind: 'passkey', id: OWN_PASSKEY } as never, subject as never);

  it('requires one existing link, fresh proof and an active credential without ever requesting bootstrap', async () => {
    const env = envOf();
    expect((await open(env, await challenge(env))).status).toBe(401);
    await link(env, 'eip155:34348:' + ATTACKER);
    const proof = await challenge(env);
    const result = await open(env, proof);
    expect(await result.json()).toMatchObject({ status: 'issued', agent: ATTACKER });
    expect((await open(env, proof)).status).toBe(400);
    chain.account(ATTACKER, { custodians: [ATTACKER_EOA] });
    expect((await open(env, await challenge(env))).status).toBe(401);
  });
  it('refuses a link on another network or two candidate accounts', async () => {
    const env = envOf();
    await link(env, 'eip155:1:' + ATTACKER);
    expect((await open(env, await challenge(env))).status).toBe(401);
    await link(env, 'eip155:34348:' + ATTACKER);
    expect((await open(env, await challenge(env))).status).toBe(401);
  });
});
