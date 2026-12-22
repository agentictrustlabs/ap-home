// Spec 448 §D — THE DEMO-PERSONA SMOKE RUN, at the level this repository can run without a live estate: the Home's own
// routes and ceremonies, the real session issuer and verifier, the real custody reads against an in-memory chain
// (fake-chain.test-support.ts — the AgentAccount rules, ECDSA checked for real), the runtime and DNS stubbed at the
// network edge. A persona signs in, acts as an organization it chartered (its key custodies it on chain; no roster
// edit), sends a message in that organization, pays from its treasury, issues a credential as the organization and buys
// the organization a name — each ALLOWED. The negative twin: the same persona cannot do any of it as an account its key
// does not custody. Live gate: the same run on a development estate before and after the ap-home branches merge.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair } from '@agenticprimitives/connect';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { hashDelegation } from '@agenticprimitives/delegation';
import { FakeChain } from '../_lib/fake-chain.test-support';

vi.mock('../../src/csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {} }));
const types = new Map<string, string>();
vi.mock('@agenticprimitives/agent-naming', async (orig) => ({
  ...(await orig<typeof import('@agenticprimitives/agent-naming')>()),
  AgentNamingClient: class { async readDerivedType(a: string) { return { agentType: types.get(a.toLowerCase()) ?? null, serviceRole: null, agentSubtype: null, agentKind: null }; } },
}));

import { onRequestPost as demoSignin } from './demo-accounts';
import { onRequestPost as personaSign } from './persona-sign';
import { onRequestPost as channels } from './channels';
import { onRequestPost as namingTicket } from './naming-ticket';
import { mintMandate } from '../../src/home/ask';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';

const NATHAN = '0x1111111111111111111111111111111111111111';
const NATHAN_KEY = `0x${'a7'.repeat(32)}` as Hex;
const NATHAN_EOA = privateKeyToAccount(NATHAN_KEY).address;
const ORG = '0x3333333333333333333333333333333333333333'; // chartered by nathan, in no roster
const TREASURY = '0x5555555555555555555555555555555555555555'; // nathan's treasury
const STRANGER = '0x9999999999999999999999999999999999999999'; // someone else's organization
const PAYEE = '0x8888888888888888888888888888888888888888';
const HOME = 'https://home.test';
const RUNTIME = 'https://runtime.test';
const CLIENT = 'coach-assist-ws';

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
const runtimeCalls: { url: string; body: Record<string, unknown> }[] = [];
beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  base = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)), BROKER_KID: 'k', DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://chain.test', A2A_CUSTODY_URL: RUNTIME, NAMING_GATE_PRIVATE_KEY: `0x${'42'.repeat(32)}`,
    // A development estate, as every existing estate declares it (estates/*.estate.json homeSettings).
    ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true',
    DEMO_PERSONA_KEYS: JSON.stringify({ nathan: { sa: NATHAN, eoaPrivateKey: NATHAN_KEY, name: 'Nathan' } }),
  };
});
beforeEach(() => {
  runtimeCalls.length = 0;
  chain = new FakeChain();
  chain.account(NATHAN, { custodians: [NATHAN_EOA] });
  chain.account(ORG, { custodians: [NATHAN_EOA] });
  chain.account(TREASURY, { custodians: [NATHAN_EOA] });
  chain.account(STRANGER, { custodians: ['0x7777777777777777777777777777777777777777'] });
  types.clear(); types.set(ORG, 'org'); types.set(NATHAN, 'person'); types.set(STRANGER, 'org');
  chain.install({ other: async (url, init) => {
    if (url.startsWith(RUNTIME)) { runtimeCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) }); return new Response(JSON.stringify({ ok: true, messageId: 'm1' })); }
    return new Response(JSON.stringify({ Status: 3 }), { headers: { 'content-type': 'application/dns-json' } }); // DNS: no such domain
  } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const envOf = () => ({ ...base, AUTH_CODES: makeKV() }) as never;
const call = (fn: (c: never) => Promise<Response>, path: string, env: never, body: unknown, bearer?: string) =>
  fn({ request: new Request(`${HOME}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) }), env } as never);
const signIn = async (env: never, as?: string) => {
  const r = await call(demoSignin as never, '/connect/demo-signin', env, { handle: 'nathan', client_id: CLIENT, ...(as ? { as } : {}) });
  return { status: r.status, session: ((await r.json()) as { homeSession?: string }).homeSession };
};
/** The Home's signer for a demo persona: /connect/persona-sign under the given session. */
const personaSigner = (env: never, session: string) => async (digest: Hex): Promise<Hex> => {
  const r = await call(personaSign as never, '/connect/persona-sign', env, { digest }, session);
  const b = (await r.json()) as { signature?: Hex; error?: string; persona?: boolean };
  if (!b.signature) throw new Error(`persona-sign: ${b.error ?? `persona ${String(b.persona)}`}`);
  return b.signature;
};
const NOW = Math.floor(Date.now() / 1000);
const requirementFor = (delegator: Address, kind: 'pay' | 'issue') => ({
  kind: 'authority_required' as const, runRef: 'r', delegate: '0xd34c3fbc89706dd57d426546dcebd3ba926ede35' as Address, delegator,
  capability: kind === 'pay' ? 'treasury.payment.execute' : 'credential.issue', stepRef: 's0', summary: '',
  requirement: kind === 'pay'
    ? { type: 'urn:ap:rar:treasury.payment.execute', actions: ['treasury.payment.execute'], locations: [delegator], limits: { payee: PAYEE, asset: CONTRACTS.mockUsdc, maxAmount: '1000000', maxAggregate: '1000000', maxRedemptionsPerWindow: 1, windowSeconds: 3600 }, intentDigest: `0x${'ab'.repeat(32)}` as Hex, planDigest: `0x${'9a'.repeat(32)}` as Hex, validAfter: NOW - 60, validUntil: NOW + 3600 }
    : { type: 'urn:ap:rar:capability', actions: ['credential.issue'], locations: [delegator], intentDigest: `0x${'cd'.repeat(32)}` as Hex, planDigest: `0x${'9b'.repeat(32)}` as Hex, validAfter: NOW - 60, validUntil: NOW + 3600 },
});
/** Does the minted mandate verify at its delegator on chain (ERC-1271, the account's own rule)? */
const verifiesOnChain = async (wire: { delegator: string; delegate: string; authority: string; caveats: unknown[]; salt: string; signature: string }) => {
  const digest = hashDelegation({ ...wire, salt: BigInt(wire.salt) } as never, CHAIN_ID, CONTRACTS.delegationManager);
  const acct = chain.accounts.get(wire.delegator.toLowerCase())!;
  return (await (chain as unknown as { validSig: (a: unknown, h: Hex, s: Hex) => Promise<boolean> }).validSig(acct, digest, wire.signature as Hex));
};

describe('demo-persona smoke run on a development estate (spec 448 §D) — each act ALLOWED', () => {
  it('signs in, acts as its chartered organization, sends a message, pays from its treasury, issues a credential, buys a name', async () => {
    const env = envOf();
    // 1. sign in as the persona
    const me = await signIn(env);
    expect(me.status).toBe(200);
    // 2. act as the organization it chartered — decided on chain, no roster edit
    const org = await signIn(env, ORG);
    expect(org.status).toBe(200);
    // 3. send a message in the organization (the Home forwards it, with the organization's session, to the runtime)
    const msg = await call(channels as never, '/connect/channels', env, { action: 'post', communityId: ORG, channelId: 'general', bodyText: 'hello' }, org.session);
    expect(msg.status).toBe(200);
    expect(runtimeCalls.some((c) => c.url.endsWith(`/interactions/${ORG}/channels.post`) && c.body.session === org.session)).toBe(true);
    // 4. pay from its treasury: a plan-bound payment mandate as the treasury, signed through persona-sign, valid on chain
    const pay = await mintMandate(requirementFor(TREASURY, 'pay') as never, personaSigner(env, me.session!));
    expect(await verifiesOnChain(pay as never)).toBe(true);
    // 5. issue a credential as the organization: the steward's plan-bound mandate, signed under the organization session
    const issue = await mintMandate(requirementFor(ORG, 'issue') as never, personaSigner(env, org.session!));
    expect(await verifiesOnChain(issue as never)).toBe(true);
    // 6. buy the organization a name: the naming gate signs a ticket for an owner the session's credential custodies
    const ticket = await call(namingTicket as never, '/connect/naming-ticket', env, { label: 'zqxwvgrace', tld: 'org', owner: ORG, payer: TREASURY }, org.session);
    expect(ticket.status).toBe(200);
    expect(((await ticket.json()) as { signature?: string }).signature).toMatch(/^0x/);
  });
});

describe('the negative twin — the same persona, an account its key does not custody (spec 448 §D)', () => {
  it('cannot sign in as it, cannot have a mandate as it verify, cannot buy it a name', async () => {
    const env = envOf();
    const stranger = await signIn(env, STRANGER);
    expect(stranger.status).toBe(403);
    expect(stranger.session).toBeUndefined();
    const me = await signIn(env);
    // persona-sign signs only with nathan's key — which does not make a mandate AS the stranger valid on chain
    const forged = await mintMandate(requirementFor(STRANGER, 'issue') as never, personaSigner(env, me.session!));
    expect(await verifiesOnChain(forged as never)).toBe(false);
    const ticket = await call(namingTicket as never, '/connect/naming-ticket', env, { label: 'zqxwvgrace', tld: 'org', owner: STRANGER, payer: TREASURY }, me.session);
    expect(ticket.status).toBe(403);
  });
});

describe('charter-and-buy: a declared person previews a name for a non-person child (audit P8-6 review — restore before rollout)', () => {
  it('the child preview passes for a person creating an organization, while the person\'s own ticket for .org stays refused', async () => {
    const env = envOf();
    const me = await signIn(env);
    const child = await call(namingTicket as never, '/connect/naming-ticket', env, { label: 'zqxwvgrace', tld: 'org', owner: NATHAN, payer: TREASURY, preview: true, child: true }, me.session);
    expect(child.status).toBe(200);
    const own = await call(namingTicket as never, '/connect/naming-ticket', env, { label: 'zqxwvgrace', tld: 'org', owner: NATHAN, payer: TREASURY, child: true }, me.session);
    expect(own.status).toBe(403); // `child` is honoured only on a preview, which signs nothing
  });
});
