// Spec 448 rule 4 — the hand-off child binds THE PARENT'S PLAN DIGEST (the member form). This file held the earlier rule
// (INT-app's report: the child bound the one-step plan the specialist receives), which the published verifier superseded:
// a plan-bound parent is now judged against the parent plan's digest at the specialist, through the membership the
// specialist presents (`planMember`), and the child must bind that same digest or the chain is not attenuated.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { handoffChildRequirement } from '../src/harness-run.js';
import { planDigest } from '@agenticprimitives/orchestration';

describe('the hand-off child binds the parent plan (spec 448 rule 4, member form)', () => {
  it('keeps the parent plan digest, and narrows only the window inside the parent\'s', async () => {
    const parentPlan = { steps: [{ toolId: 'a.read', args: {}, id: 's0' }, { toolId: 'treasury.payment.execute', args: { payee: '0x' + '1'.repeat(40) }, id: 's1' }] };
    const parentReq = { type: 'urn:x', intentDigest: '0x' + 'a'.repeat(64), actions: ['call'], validAfter: 0, validUntil: 2_000_000_000, planDigest: await planDigest(parentPlan as never) } as never;
    const child = handoffChildRequirement(parentReq, 1_000_000_000);
    expect(child.planDigest).toBe((parentReq as { planDigest: string }).planDigest);
    expect(child.intentDigest).toBe('0x' + 'a'.repeat(64));
    expect(child.validAfter).toBe(999_999_940);
    expect(child.validUntil).toBe(1_000_000_600);
  });
});
