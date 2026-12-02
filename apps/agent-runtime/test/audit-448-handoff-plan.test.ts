// Spec 448 rule 4 (INT-app's report): a hand-off's child mandate carries the digest of the one-step plan the specialist
// actually receives — not a copy of the parent's binding, which names a plan the specialist never runs.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { handoffChildRequirement } from '../src/harness-run.js';
import { planDigest } from '@agenticprimitives/orchestration';

describe('the hand-off child binds the plan the specialist runs (spec 448 rule 4)', () => {
  it('replaces the parent plan digest with the child plan\'s, and narrows the window inside the parent\'s', async () => {
    const parentPlan = { steps: [{ toolId: 'a.read', args: {}, id: 's0' }, { toolId: 'treasury.payment.execute', args: { payee: '0x' + '1'.repeat(40) }, id: 's1' }] };
    const childPlan = { steps: [{ toolId: 'treasury.payment.execute', args: { payee: '0x' + '1'.repeat(40) }, id: 's0' }] };
    const parentReq = { type: 'urn:x', intentDigest: '0x' + 'a'.repeat(64), actions: ['call'], validAfter: 0, validUntil: 2_000_000_000, planDigest: await planDigest(parentPlan as never) } as never;
    const child = await handoffChildRequirement(parentReq, childPlan as never, 1_000_000_000);
    expect(child.planDigest).toBe(await planDigest(childPlan as never));
    expect(child.planDigest).not.toBe((parentReq as { planDigest: string }).planDigest);
    expect(child.intentDigest).toBe('0x' + 'a'.repeat(64));
    expect(child.validUntil).toBe(1_000_000_600);
  });
});
