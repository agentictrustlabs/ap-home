// Ring 0 spec 466 L25. A first name is one operation: the type declaration, then the payment.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ticket: vi.fn(), declare: vi.fn(), execute: vi.fn() }));
vi.mock('../connect-client', () => ({
  requestClaimTicket: h.ticket, declareTypeCalls: h.declare, executeCalls: h.execute, presentRegisteredName: vi.fn(),
}));
import { buyNameEstatePays } from './estate-services-client';

const A = (n: string) => ('0x' + n.repeat(40)) as `0x${string}`;
const H = (n: string) => ('0x' + n.repeat(64)) as `0x${string}`;
const cfg = { enabled: true, coin: { chainId: 1, commonsChainId: 2, coin: A('1'), credits: A('2'), services: A('3'), desk: A('4'), commonsSubregistries: { me: A('5') } },
  credits: { rules: [{ badge: 'member', kinds: ['naming'] }] } } as never;
const ticket = { parentNode: H('1'), label: 'one', owner: A('6'), payer: A('4'), price: 1n, domain: H('2'), expiry: 9n, nonce: H('3') };
const payment = { estate: H('1'), rule: H('1'), person: A('6'), limit: '5', chainId: '2', service: A('4'), kind: H('1'), amount: '1', dataHash: H('1'), bind: H('1'), expiry: '2', nonce: H('1') };
const buy = () => buyNameEstatePays({ cfg, token: 't', person: A('6'), label: 'one', tld: 'me', signOwner: async () => '0x' });

beforeEach(() => {
  vi.resetAllMocks();
  h.execute.mockResolvedValue({ ok: true, txHash: H('9') });
  h.declare.mockResolvedValue([{ to: A('7'), data: '0xdeca' }]);
  asked = []; answer = {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => { asked.push([url, JSON.parse(String(init.body))]); return Response.json({ ok: true, payment, signature: '0x00', data: '0x00', credits: A('2'), ...answer }); });
});
let asked: [string, Record<string, unknown>][] = [];
let answer: object = {};

it('declares and pays in one submission when the gate says the type is undeclared', async () => {
  answer = { declare: true };
  expect(await buy()).toMatchObject({ ok: true });
  // One request for the ticket and the payment (spec 466), and no separate ticket.
  expect(asked).toEqual([['/connect/naming-claim', { label: 'one', tld: 'me', owner: A('6'), declares: true }]]);
  expect(h.ticket).not.toHaveBeenCalled();
  expect(h.execute).toHaveBeenCalledTimes(1);
  const [, , calls, options] = h.execute.mock.calls[0]!;
  expect(calls.map((c: { to: string }) => c.to)).toEqual([A('7'), A('2')]);
  expect(options).toEqual({ singleSubmission: true });
});
it('only pays when the type is declared', async () => {
  await buy();
  expect(h.declare).not.toHaveBeenCalled();
  expect(h.execute.mock.calls[0]![2]).toHaveLength(1);
});
it('pays nothing when the declaration cannot be prepared', async () => {
  answer = { declare: true };
  h.declare.mockRejectedValue(Error('chain'));
  await expect(buy()).rejects.toThrow('chain');
  expect(h.execute).not.toHaveBeenCalled();
});
it('pays nothing, and says why, when the Home refuses', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ error: 'already_claimed', detail: 'This agent already owns one.me.' }, { status: 409 }));
  expect(await buy()).toEqual({ ok: false, error: 'This agent already owns one.me.' });
  expect(h.execute).not.toHaveBeenCalled();
});
it('sends the badge email only under a rule that asks for it, apart from the domain email', async () => {
  const under = (badge: string) => buyNameEstatePays({ cfg: { ...(cfg as object), credits: { rules: [{ badge, kinds: ['naming'] }] } } as never, token: 't', person: A('6'), label: 'one', tld: 'me', email: 'badge@x.test', domainEmail: 'domain@x.test', signOwner: async () => '0x' });
  await under('member'); await under('email-verified');
  expect(asked[0]![1]).toMatchObject({ email: 'domain@x.test' }); expect(asked[0]![1]).not.toHaveProperty('badgeEmail');
  expect(asked[1]![1]).toMatchObject({ email: 'domain@x.test', badgeEmail: 'badge@x.test' });
});
it('an accredited badge keeps its two steps: a ticket, then terms to approve', async () => {
  h.ticket.mockResolvedValue({ ok: true, ticket, signature: '0x00' });
  answer = { challenge: undefined };
  await buyNameEstatePays({ cfg: { ...(cfg as object), credits: { rules: [{ id: 'a', badge: 'accredited', kinds: ['naming'] }] } } as never, token: 't', person: A('6'), label: 'one', tld: 'me', signOwner: async () => '0x' });
  expect(h.ticket).toHaveBeenCalledTimes(1);
  expect(asked.map(([u, b]) => [u, b.prepare])).toEqual([['/connect/estate-pay', true]]);
  expect(h.execute).not.toHaveBeenCalled();
});
