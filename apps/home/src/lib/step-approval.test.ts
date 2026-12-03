// H12 point 7 — the Home's restatement of the step-approval binding is byte-equal to Ring 0's (`approvalsToSignWithMandate`,
// harness alpha.34, over orchestration's `approvalBindingFor` / `approvalDigest`), for every shape of arguments a step
// carries; and an offer that is not the delegator's to give is refused before anything is computed.
import { describe, expect, it } from 'vitest';
import { approvalsToSignWithMandate } from '@agenticprimitives/harness';
import { stepApprovalDigests, stepApprovalOf, canonicalJson } from './step-approval';

const ME = '0x00000000000000000000000000000000000a11ce';
const MANDATE = `0x${'4d'.repeat(32)}` as const;
const PLAN = `0x${'9a'.repeat(32)}`;
const ARGS: Array<Record<string, unknown>> = [
  {},
  { credentialId: 'abc', publicKey: { x: '0x01', y: '0x02' }, label: 'Pixel 9' },
  { b: 1, a: [3, 2, { z: null, y: true, x: false }], c: -0, d: 1e21, e: 0.1 },
  { 'ünï': 'cödé   "q" \\ \n\t\u0001', emoji: '🙂', nested: { deep: [[[]]] } },
  { amount: '5000000', payee: '0x00000000000000000000000000000000000000f1', memo: 'Memo R-1: pay exactly 4.99 USDC' },
];

describe('H12 point 7 — the browser binding is the harness binding', () => {
  for (const [i, args] of ARGS.entries()) {
    it(`shape ${i}: byte-equal to approvalsToSignWithMandate`, async () => {
      const ring0 = await approvalsToSignWithMandate({
        mandateRef: MANDATE, runRef: 'whatever-the-host-calls-it', planDigest: PLAN, approver: ME,
        required: { stepRef: 's0', toolId: 'account.passkey.add', capability: { id: 'account.passkey.add', action: 'write' }, risk: 'high', args },
        discharge: { 'second-party-approval': { role: 'steward' } },
      });
      const mine = await stepApprovalDigests({ approver: ME, stepRef: 's0', toolId: 'account.passkey.add', capabilityId: 'account.passkey.add', args, obligations: ring0.map(() => ({ kind: 'second-party-approval' })) }, MANDATE, PLAN);
      expect(ring0.length).toBe(1);
      expect(mine).toEqual(ring0.map((r) => r.digest));
    });
  }
  it('a different mandate, step or argument gives a different digest', async () => {
    const base = { approver: ME, stepRef: 's0', toolId: 't', capabilityId: 't', args: { a: 1 }, obligations: [{ kind: 'second-party-approval' }] };
    const d = await stepApprovalDigests(base, MANDATE, PLAN);
    expect(await stepApprovalDigests(base, `0x${'4e'.repeat(32)}`, PLAN)).not.toEqual(d);
    expect(await stepApprovalDigests({ ...base, stepRef: 's1' }, MANDATE, PLAN)).not.toEqual(d);
    expect(await stepApprovalDigests({ ...base, args: { a: 2 } }, MANDATE, PLAN)).not.toEqual(d);
  });
  it('canonical JSON refuses what is not JSON (never a silently different digest)', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: '\ud800' })).toThrow();
  });
});

describe('H12 point 7 — an offer that is not hers to give here is refused', () => {
  const reply = (over: Record<string, unknown>) => ({ delegator: ME, stepRef: 's0', capability: 'account.passkey.add',
    stepApproval: { approver: ME, stepRef: 's0', toolId: 'account.passkey.add', capabilityId: 'account.passkey.add', args: {}, obligations: [{ kind: 'second-party-approval' }], ...over } });
  it('her own, for this step and capability: accepted', () => { expect(stepApprovalOf(reply({}))?.approver).toBe(ME); });
  it('no offer: none', () => { expect(stepApprovalOf({ delegator: ME, stepRef: 's0', capability: 'x' })).toBeNull(); });
  for (const [name, over] of [
    ['another approver (her operation approves only for her account)', { approver: '0x00000000000000000000000000000000000000b0' }],
    ['another step', { stepRef: 's1' }],
    ['another capability', { capabilityId: 'treasury.payment.execute' }],
    ['an obligation she does not discharge by approving', { obligations: [{ kind: 'quorum' }] }],
    ['no obligation', { obligations: [] }],
  ] as const) {
    it(`refused: ${name}`, () => { expect(() => stepApprovalOf(reply(over))).toThrow(/nothing was signed/); });
  }
});
