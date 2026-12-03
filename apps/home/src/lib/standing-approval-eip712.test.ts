// aims-w2 H12 — the browser's standing approval is the harness's, byte for byte. The harness is the one definition (the
// runtime verifies with it); this module exists only because the harness entry cannot load in a client bundle. Every
// shape is held equal: a payment wire, a non-value wire with argument bounds (unsorted, mixed case), and an expiry
// tighter than the wire's. NEGATIVE TWIN: a body that differs in one field gives a different digest in both.
import { describe, it, expect } from 'vitest';
import { buildStandingWire, type StandingWireV1 } from '@agenticprimitives/delegation';
import * as ring0 from '@agenticprimitives/harness';
import * as here from './standing-approval-eip712';

const E = { delegationManager: '0x0000000000000000000000000000000000000010', timestamp: '0x0000000000000000000000000000000000000011', value: '0x0000000000000000000000000000000000000012', allowedTargets: '0x0000000000000000000000000000000000000022', allowedMethods: '0x0000000000000000000000000000000000000033', payment: '0x0000000000000000000000000000000000000044', digestBinding: '0x00000000000000000000000000000000000000d9' };
const PERSON = '0x00000000000000000000000000000000000000A1';
const wire = (capability: string, payment?: boolean): StandingWireV1 => buildStandingWire({
  template: 'act-as-me', delegator: (payment ? '0x00000000000000000000000000000000000000c1' : PERSON) as never, delegate: '0x00000000000000000000000000000000000000b1' as never, capability,
  ...(payment ? { payment: { payee: '0x00000000000000000000000000000000000000F1' as never, asset: '0x0000000000000000000000000000000000000FF1' as never, maxAmount: 5_000_000n } } : {}),
  validForSeconds: 30 * 86400, enforcers: E as never, chainId: 34348, delegationManager: E.delegationManager as never,
}).standing;

describe('the Home\'s standing approval equals the harness\'s (H12)', () => {
  const cases: Array<[string, StandingWireV1, { validUntil?: number; bounds?: Record<string, string[]> }]> = [
    ['a payment wire', wire('treasury.payment.execute', true), {}],
    ['a non-value wire with argument bounds', wire('gmail.message.send'), { bounds: { to: ['Bob@Example.com', 'alice@example.com', 'bob@example.com'], cc: [] } }],
    ['an expiry tighter than the wire\'s', wire('treasury.payment.execute', true), { validUntil: 2_000_000_000 }],
  ];
  for (const [what, w, opts] of cases) {
    it(what, () => {
      const a = ring0.standingApprovalFor(w, PERSON, opts);
      const b = here.standingApprovalFor(w, PERSON, opts);
      expect(b).toEqual(a);
      expect(here.standingApprovalDigest(b)).toBe(ring0.standingApprovalDigest(a));
    });
  }
  it('NEGATIVE TWIN: one field changed changes the digest in both', () => {
    const a = ring0.standingApprovalFor(wire('treasury.payment.execute', true), PERSON);
    const changed = { ...a, maxAmount: '5000001' };
    expect(here.standingApprovalDigest(changed)).toBe(ring0.standingApprovalDigest(changed));
    expect(here.standingApprovalDigest(changed)).not.toBe(here.standingApprovalDigest(a));
  });
});
