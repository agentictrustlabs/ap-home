// aims-w2 review B1 (ii), option (a) owner-chosen: on a DEVELOPMENT estate only, the Home signs a parked run's approval
// with the estate's declared demo steward PERSONA'S OWN key (the persona-signing machinery /connect/persona-sign uses), so
// the runtime receives a genuine distinct-party signature. Real: the Home session issuer + verifier, the demo-custody
// roster parser (the steward in its own DEMO_PERSONA_KEYS_STEWARD slot) and its EIP-191 signer, signature recovery. The
// run record is the runtime's REAL stored shape (`awaiting` as `/harness/ask` saves a signature park, with digest +
// signer). Stand-ins: the runtime's network edge (GET /harness/run) and the on-chain stewardship verdict
// (`verifiedStewardship`, tested on its own in verify-stewardship / verify-delegation).
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress, type Hex } from 'viem';

const stewardships = new Set<string>();
const stewardshipAsks: string[] = [];
vi.mock('../_lib/steward-record', () => ({
  verifiedStewardship: async (_env: unknown, person: string, org: string) => {
    stewardshipAsks.push(`${person}->${org}`);
    return stewardships.has(`${person}->${org}`) ? { delegator: org, delegate: person, signature: '0x01' } : null;
  },
}));

import { onRequestPost } from './demo-steward-approve';
import { resolveOrigin } from '../_lib/origin';
import { getServer } from '../_lib/server-broker';
import { FakeChain } from '../_lib/fake-chain.test-support';

const MAYA = '0x1111111111111111111111111111111111111111';
const MAYA_KEY = `0x${'a7'.repeat(32)}` as Hex;
const STEWARD = '0x5555555555555555555555555555555555555555';
const STEWARD_KEY = `0x${'b8'.repeat(32)}` as Hex;
const HOME = 'https://home.test';
const RUNTIME = 'https://runtime.test';
const RUN = 'ask-mx1';
const DIGEST = `0x${'d1'.repeat(32)}` as Hex;

let base: Record<string, unknown>;
let iss: string;
const runtimeCalls: string[] = [];
let awaiting: Record<string, unknown> | null;
let chain: FakeChain;
beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  base = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)), BROKER_KID: 'k', DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://chain.test', A2A_CUSTODY_URL: RUNTIME,
    // A development estate as the builder writes it from estates/<id>.estate.json.
    DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true', ESTATE_STAGE: 'development', DEMO_APPROVAL_STEWARD: STEWARD,
    DEMO_PERSONA_KEYS: JSON.stringify({ maya: { sa: MAYA, eoaPrivateKey: MAYA_KEY, name: 'Maya Chen' } }),
    DEMO_PERSONA_KEYS_STEWARD: JSON.stringify({ steward: { sa: STEWARD, eoaPrivateKey: STEWARD_KEY, name: 'Demo Steward' } }),
    AUTH_CODES: { async get() { return null; }, async put() {}, async delete() {} },
  };
  iss = resolveOrigin(new Request(HOME), base as never);
});
beforeEach(() => {
  runtimeCalls.length = 0; stewardshipAsks.length = 0; stewardships.clear(); stewardships.add(`${STEWARD}->${MAYA}`);
  // The run record exactly as the runtime saves a signature park (apps/agent-runtime/src/index.ts, `awaiting`).
  awaiting = { kind: 'signature', prompt: 'This needs a second party to approve it: … the demo steward …', stepRef: 's0', expiresAt: Date.now() + 30 * 60_000, digest: DIGEST, signer: STEWARD };
  chain = new FakeChain();
  chain.account(STEWARD, { custodians: [privateKeyToAccount(STEWARD_KEY).address] });
  chain.install({ other: async (u: string) => {
    runtimeCalls.push(u);
    const q = new URL(u).searchParams;
    if (!u.startsWith(`${RUNTIME}/harness/run?`)) return new Response('{}', { status: 404 });
    // The runtime answers only a run the session's person may resume (claimableBy): maya's run on maya's agent.
    if (q.get('addressee') !== MAYA || q.get('runRef') !== RUN) return Response.json({ ok: false, error: 'no such run' }, { status: 404 });
    return Response.json({ ok: true, runRef: RUN, addressee: MAYA, message: 'add a passkey', supplied: [], awaiting, presentedCount: 0 });
  } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const sessionFor = async (env: Record<string, unknown>, who: string) =>
  mintAgentSession({ sub: `eip155:34348:${who}` as never, principal: { kind: 'siwe-eoa', id: who, assurance: 'asserted', role: 'login-grade' } as never, assurance: 'asserted', aud: 'demo-sso', iss, ttlSeconds: 600 }, (await getServer(env as never)).signer);
const call = async (env: Record<string, unknown>, body: unknown, who: string | null = MAYA) => {
  const token = who ? await sessionFor(env, who) : null;
  return onRequestPost({ request: new Request(`${HOME}/connect/demo-steward-approve`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env } as never);
};
const ask = { addressee: MAYA, runRef: RUN, digest: DIGEST };

describe('/connect/demo-steward-approve — the development estate\'s demo steward signs with ITS OWN key', () => {
  it('development estate, her parked run waits on the steward for this digest, the stewardship verifies ⇒ the STEWARD\'s signature', async () => {
    const r = await call(base, ask);
    expect(r.status).toBe(200);
    const b = await r.json() as { signer: string; signature: Hex; approvedBy: string };
    expect(b.signer).toBe(STEWARD);
    expect(b.approvedBy).toBe('demo-steward');
    // A genuine distinct-party signature: EIP-191 over the raw digest by the STEWARD's custodian, never hers.
    const by = await recoverMessageAddress({ message: { raw: DIGEST }, signature: b.signature });
    expect(by).toBe(privateKeyToAccount(STEWARD_KEY).address);
    expect(by).not.toBe(privateKeyToAccount(MAYA_KEY).address);
    // It read the run under HER session, and the steward's stewardship OF HER.
    expect(runtimeCalls).toHaveLength(1);
    expect(stewardshipAsks).toEqual([`${STEWARD}->${MAYA}`]);
  });
  it('the probe answers the declared steward on a development estate', async () => {
    const r = await call(base, {});
    expect(await r.json()).toEqual({ ok: true, steward: STEWARD });
  });
  it('requires the steward wallet still to control its own account before signing', async () => {
    chain.account(STEWARD, { custodians: [] });
    const r = await call(base, ask);
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'demo_custody_unverified' });
  });
  it('refuses an approval before forwarding the session when the selected runtime is blank', async () => {
    const r = await call({ ...base, A2A_CUSTODY_URL: '' }, ask);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'runtime_not_configured' });
    expect(runtimeCalls).toHaveLength(0);
    expect(stewardshipAsks).toHaveLength(0);
  });
  it('NEGATIVE TWIN: a PRODUCTION-declared estate has no such behaviour — 404, nothing read, nothing signed', async () => {
    for (const stage of ['production', undefined, ' development', 'Development']) {
      const env = { ...base, ESTATE_STAGE: stage };
      const r = await call(env, ask);
      expect(r.status, String(stage)).toBe(404);
      expect(JSON.stringify(await r.json())).not.toMatch(/signature/);
      expect((await call(env, {})).status).toBe(404); // the probe too: the Ask never offers it
    }
    expect(runtimeCalls).toHaveLength(0);
  });
  it('NEGATIVE TWIN: demo-persona routes off (a production Home) ⇒ 404 even if a stage says development', async () => {
    expect((await call({ ...base, DEMO_PERSONAS_ENABLED: 'false' }, ask)).status).toBe(404);
  });
  it('NEGATIVE TWIN: the digest is not the one her run waits on ⇒ refused, nothing signed', async () => {
    const r = await call(base, { ...ask, digest: `0x${'e2'.repeat(32)}` });
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toBe('digest_mismatch');
  });
  it('NEGATIVE TWIN: her run waits on someone other than the declared steward ⇒ refused', async () => {
    awaiting = { ...awaiting!, signer: MAYA };
    const r = await call(base, ask);
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toBe('not_the_steward');
  });
  it('NEGATIVE TWIN: a run that is not hers (the runtime will not show it to her) ⇒ refused', async () => {
    expect((await call(base, { ...ask, runRef: 'someone-elses' })).status).toBe(403);
  });
  it('NEGATIVE TWIN: the steward holds no stewardship of her on chain ⇒ refused', async () => {
    stewardships.clear();
    const r = await call(base, ask);
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toBe('no_stewardship');
  });
  it('NEGATIVE TWIN: no session ⇒ 401; the steward asking for itself ⇒ 403; not waiting on a signature ⇒ 409', async () => {
    expect((await call(base, ask, null)).status).toBe(401);
    expect((await call(base, ask, STEWARD)).status).toBe(403);
    awaiting = { kind: 'data', prompt: 'which one?', stepRef: 's0', expiresAt: Date.now() + 60_000 };
    expect((await call(base, ask)).status).toBe(409);
  });
  it('NEGATIVE TWIN: the Home holds no key for the declared steward ⇒ 404', async () => {
    expect((await call({ ...base, DEMO_PERSONA_KEYS_STEWARD: undefined }, ask)).status).toBe(404);
  });
});
