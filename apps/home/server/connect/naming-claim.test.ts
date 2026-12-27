// One request for the ticket and the payment (Ring 0 spec 466): both routes' own checks still decide, in their order.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const PERSON = A(0x1111); const [COIN, CREDITS, SERVICES, DESK, BRIDGE, ME, TREASURY] = [1, 2, 3, 4, 5, 6, 0x7777].map(A) as Address[];
const KEY = `0x${'42'.repeat(32)}` as Hex;
const gate = privateKeyToAccount(KEY).address;
const h = vi.hoisted(() => ({ claim: vi.fn(), custodies: true, type: 'person' as string | null }));
vi.mock('../_lib/server-broker', () => ({ getServer: async () => ({ jwks: { keys: [] } }), resolveOrigin: () => 'https://home.test', ownIssuer: () => 'https://home.test' }));
vi.mock('../_lib/home-session', () => ({ verifySession: async () => ({ ok: true, session: { sub: 'eip155:34348:0x0000000000000000000000000000000000001111' } }) }));
vi.mock('@agenticprimitives/connect', () => ({ importJwks: async () => [] }));
vi.mock('../_lib/session-custody', () => ({ sessionCustodies: async () => h.custodies }));
vi.mock('../_lib/commons-claim', () => ({ claimRefusal: h.claim, commonsClaim: vi.fn() }));
vi.mock('../_lib/commons-price', () => ({ commonsPriceOf: async () => 10_000000n }));
vi.mock('@agenticprimitives/agent-naming', async (orig) => ({
  ...(await orig<typeof import('@agenticprimitives/agent-naming')>()),
  AgentNamingClient: class { async readDerivedType() { return { agentType: h.type, serviceRole: null, agentSubtype: null, agentKind: null }; } },
}));
import { makeNamingClaim } from './naming-claim';
import { onRequestPost as realTicket } from './naming-ticket';
import type { EstatePayDeps } from './estate-pay';
import { PAYMENT_TYPES, paymentDomain, paymentFromWire, type PaymentWire } from '../../src/lib/estate-services';

const CHAIN = 34348;
const CONFIG = JSON.stringify({
  federation: { coin: { chainId: CHAIN, commonsChainId: CHAIN, coin: COIN, credits: CREDITS, services: SERVICES, desk: DESK, bridge: BRIDGE, commonsSubregistries: { me: ME } } },
  credits: { estateId: 'e', estateName: 'E', treasury: TREASURY, dailyCap: '1000', rules: [{ id: 'member', badge: 'member', limit: '10', kinds: ['naming'] }] },
});
let left = 10_000000n; let order: string[] = []; let sent: object = {}; let session: { person: Address; custodies: boolean } | null;
const deps = {
  session: async () => { order.push('session'); return session; },
  emailAgent: async () => null, commonsClaim: vi.fn(), commonsPrice: vi.fn(), demoPerson: () => false,
  chain: () => ({ estate: async () => ({ treasury: TREASURY, gate, dailyCap: 1n, spentToday: 0n, onlyKind: `0x${'0'.repeat(64)}` }), left: async () => left, listed: async () => true, funds: async () => ({ allowance: 99_000000n, balance: 99_000000n }) }),
  now: () => new Date(), nonce: () => `0x${'55'.repeat(32)}`,
} as unknown as EstatePayDeps;
const ticket = vi.fn(async (c: Parameters<typeof realTicket>[0]) => { order.push('ticket'); sent = await c.request.clone().json(); return realTicket(c); });
const ask = async (body: object = {}) => {
  const r = await makeNamingClaim(deps, ticket)({
    request: new Request('https://home.test/connect/naming-claim', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json', 'content-length': '3' }, body: JSON.stringify({ label: 'zqxwvlabel', tld: 'me', owner: PERSON, declares: true, ...body }) }),
    env: { AUTH_CODES: { async get() { return null; }, async put() {} }, ESTATE_SERVICES_JSON: CONFIG, ESTATE_PAYMENT_GATE_PRIVATE_KEY: KEY, NAMING_GATE_PRIVATE_KEY: KEY },
  } as never);
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
beforeEach(() => {
  order = []; left = 10_000000n; h.claim.mockReset().mockResolvedValue(null); h.custodies = true; h.type = 'person'; session = { person: PERSON, custodies: true }; ticket.mockClear();
  vi.stubGlobal('fetch', async () => Response.json({ Status: 3 }));
});

describe('a ticket and its payment in one request', () => {
  it('answers a payment the gate signed for this name, and asks Commons about the claim twice, as before', async () => {
    const { status, body } = await ask();
    expect(status, JSON.stringify(body)).toBe(200);
    const message = paymentFromWire(body.payment as PaymentWire);
    expect(await recoverTypedDataAddress({ domain: paymentDomain(CHAIN, CREDITS), types: PAYMENT_TYPES, primaryType: 'Payment', message, signature: body.signature })).toBe(gate);
    expect(message).toMatchObject({ person: PERSON, amount: 10_000000n, service: DESK });
    expect(h.claim).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['session', 'ticket']); // the payment's look at the session starts with the ticket
    expect(body).not.toHaveProperty('declare');
  });
  it('says when the type is still to be declared', async () => {
    h.type = null;
    expect((await ask()).body).toMatchObject({ ok: true, declare: true });
  });
  it('a refused ticket is the answer and nothing is paid', async () => {
    h.custodies = false;
    expect(await ask()).toMatchObject({ status: 403, body: { error: 'not_yours' } });
    expect(h.claim).toHaveBeenCalledTimes(1);
  });
  it('a refused payment is the answer, without the ticket', async () => {
    left = 1n;
    const over = await ask();
    expect(over).toMatchObject({ status: 402, body: { error: 'over_limit' } });
    expect(JSON.stringify(over.body)).not.toContain('nonce');
    left = 10_000000n; session = null;
    expect((await ask()).status).toBe(401);
    session = { person: A(0x9999), custodies: true }; // the ticket is another person's
    expect((await ask()).body.error).toBe('bad_ticket');
  });
  it('a claim used between the two is refused before anything is paid', async () => {
    h.claim.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 409, error: 'already_claimed', detail: 'used' });
    expect(await ask()).toMatchObject({ status: 409, body: { error: 'already_claimed' } });
  });
  it('takes only the claim\'s own fields: no preview, other payer, or payment approval', async () => {
    const { body } = await ask({ preview: true, payer: TREASURY, kind: 'kms', rule: 'x', approval: { nonce: 1 }, prepare: true });
    expect(body.preview).toBeUndefined();
    expect(paymentFromWire(body.payment as PaymentWire).service).toBe(DESK);
    expect(sent).toEqual({ label: 'zqxwvlabel', tld: 'me', owner: PERSON, payer: PERSON, desk: true, declares: true });
  });
});
