/**
 * Spec 460 §0b′ — the naming gate's Commons-desk mode: with the estate-services config, a ticket for a name paid in
 * APrim names the desk as payer and is signed under the Commons subregistry's domain; without it the mode does not
 * exist (spec 460 §0d). The session, custody and type reads are stubbed, as in naming-ticket-h15.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CLAIM_TICKET_TYPES, claimTicketDomain } from '@agenticprimitives/agent-naming';

const PERSON = '0x1111111111111111111111111111111111111111';
const DESK = '0x0000000000000000000000000000000000000004';
const COMMONS_ME = '0x0000000000000000000000000000000000000006';
const KEY = `0x${'42'.repeat(32)}` as Hex;

vi.mock('../_lib/server-broker', () => ({ getServer: async () => ({ jwks: { keys: [] } }), resolveOrigin: () => 'https://home.test', ownIssuer: () => 'https://home.test' }));
vi.mock('@agenticprimitives/connect', () => ({
  importJwks: async () => [],
  verifyAgentSession: async () => ({ ok: true, session: { sub: `eip155:34348:${PERSON}`, principal: { kind: 'siwe-eoa', id: '0x5555555555555555555555555555555555555555', assurance: 'onchain-confirmed', role: 'custody-grade' } } }),
}));
vi.mock('../_lib/session-custody', () => ({ sessionCustodies: async () => true }));
// AP Commons' price is the Commons registrar's answer; here, the federation's flat 10 APrim.
const declared = vi.hoisted(() => ({ type: 'person' as string | null }));
const check = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock('../_lib/commons-claim', () => ({ claimRefusal: check }));
vi.mock('../_lib/commons-price', () => ({ commonsPriceOf: async () => 10_000000n }));
vi.mock('@agenticprimitives/agent-naming', async (orig) => ({
  ...(await orig<typeof import('@agenticprimitives/agent-naming')>()),
  AgentNamingClient: class { async readDerivedType() { return { agentType: declared.type, serviceRole: null, agentSubtype: null, agentKind: null }; } },
}));

import { onRequestPost } from './naming-ticket';

const CONFIG = JSON.stringify({ federation: { coin: { chainId: 34348, commonsChainId: 34348, coin: '0x0000000000000000000000000000000000000001', credits: '0x0000000000000000000000000000000000000002', services: '0x0000000000000000000000000000000000000003', desk: DESK, bridge: '0x0000000000000000000000000000000000000005', commonsSubregistries: { me: COMMONS_ME } } } });
const env = (over: Record<string, unknown> = {}) => ({ AUTH_CODES: { async get() { return null; }, async put() {} }, NAMING_GATE_PRIVATE_KEY: KEY, DEMO_SSO_AUD: 'demo-sso', ESTATE_SERVICES_JSON: CONFIG, ...over });
const ask = (body: Record<string, unknown>, e = env()) => onRequestPost({
  request: new Request('https://home.test/connect/naming-ticket', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ label: 'zqxwvlabel', tld: 'me', owner: PERSON, payer: PERSON, ...body }) }),
  env: e,
} as never);

beforeEach(() => { declared.type = 'person'; check.mockResolvedValue(null); vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ Status: 3 }), { headers: { 'content-type': 'application/dns-json' } })); });

describe('the Commons desk mode', () => {
  it('refuses a new desk ticket when the agent already claimed or the registrar is unavailable', async () => {
    for (const status of [409, 503]) {
      check.mockResolvedValueOnce({ status, error: 'claim_refused', detail: 'Refused' });
      const res = await ask({ desk: true });
      expect(res.status).toBe(status);
      expect(await res.json()).not.toHaveProperty('signature');
      expect(check).toHaveBeenCalledWith(expect.objectContaining({ subregistry: COMMONS_ME, owner: PERSON, tld: 'me' }));
    }
  });
  it('signs a ticket naming the desk as payer, under the Commons subregistry’s domain', async () => {
    const r = await ask({ desk: true });
    expect(r.status).toBe(200);
    const b = (await r.json()) as { subregistry: string; ticket: Record<string, string>; signature: Hex };
    expect(b.subregistry).toBe(COMMONS_ME);
    expect(b.ticket.payer).toBe(DESK);
    const t = { ...b.ticket, price: BigInt(b.ticket.price!), expiry: BigInt(b.ticket.expiry!) } as never;
    expect(b.ticket.price, 'the Commons registrar\'s price, not the package table').toBe('10000000');
    const signer = await recoverTypedDataAddress({ domain: claimTicketDomain(34348, COMMONS_ME as Hex), types: CLAIM_TICKET_TYPES, primaryType: 'ClaimTicket', message: t, signature: b.signature });
    expect(signer).toBe(privateKeyToAccount(KEY).address);
  });
  it('does not exist without the config, and refuses an ending the desk does not sell', async () => {
    expect((await ask({ desk: true }, env({ ESTATE_SERVICES_JSON: undefined }))).status).toBe(400);
    expect((await ask({ desk: true, tld: 'org' })).status).toBe(400);
  });
  // Ring 0 spec 466 L25: the declaration and the payment are one all-or-nothing operation.
  it('signs for a person who never declared a type only when the declaration goes with their own .me payment', async () => {
    declared.type = null;
    const refused = await ask({ desk: true });
    expect(refused.status).toBe(409);
    expect(await refused.json()).not.toHaveProperty('signature');
    expect((await ask({ declares: true })).status, 'not at the desk').toBe(409);
    expect((await ask({ desk: true, declares: true, owner: '0x9999999999999999999999999999999999999999' })).status, 'another agent').toBe(409);
    const r = await ask({ desk: true, declares: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ declare: true, ticket: { owner: PERSON, payer: DESK } });
  });
  it('still refuses a different declared type, and never asks a declared person to declare again', async () => {
    declared.type = 'treasury';
    expect((await ask({ desk: true, declares: true })).status).toBe(403);
    declared.type = 'person';
    expect(await (await ask({ desk: true, declares: true })).json()).not.toHaveProperty('declare');
  });
});
