// Audit 2026-12-02 H-5 / T4-3 (spec 448 rule 5) at the pin bump: a resume WITHOUT `untrustedSeen: false` is now treated as
// tainted, so the checkpoint must say the run's taint every time it parks. `executedOf` writes it always (false included)
// and carries the loop's obligations / mid-unwind state when there are any.
// NEGATIVE TWIN: the runtime's checkpoint wrote `{ plan, completed }` only. Under the new loop a CLEAN run resumed from such
// a row parks its outbound step for a confirmation nobody asked for; resumed from `executedOf`, it sends.
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec } from '@agenticprimitives/orchestration';
import { executedOf } from '../src/harness-runs.js';

const tools: ToolSpec[] = [
    { id: 'mail.send', description: 'send', outbound: true, inputSchema: { type: 'object', properties: { to: {} } } },
];
const plan = { steps: [{ id: 's1', toolId: 'mail.send', args: { to: 'bob' } }] };
const intent = { goal: 'write to bob' };

const resume = async (executed: { plan: unknown; completed: unknown[]; untrustedSeen?: boolean }) => {
  const sent: string[] = [];
  const r = await runIntent(intent, {
    planner: createRuleBasedPlanner([]), tools, runRef: 'r1', resume: executed as never,
    supplied: [{ stepRef: 's0', data: { n: 'x' } }],
    invoke: async (t) => { if (t === 'mail.send') sent.push('bob'); return { ok: true }; },
  });
  return { r, sent };
};

describe('the checkpoint says the run\'s taint (audit H-5, spec 448 rule 5)', () => {
  it('executedOf always writes untrustedSeen, and only what the loop returned beside it', () => {
    expect(executedOf({ plan, steps: [], receipts: [] }, {})).toMatchObject({ plan, untrustedSeen: false });
    expect(executedOf({ plan, steps: [], receipts: [] }, { untrustedSeen: true })).toMatchObject({ untrustedSeen: true });
    expect(executedOf({ plan, steps: [], receipts: [] }, {})).not.toHaveProperty('obligations');
    expect(executedOf({ plan, steps: [], receipts: [] }, { obligations: [{ stepRef: 's0' }] })).toHaveProperty('obligations');
  });
  it('the step a run may have performed is kept unchanged, through JSON as the task object stores it; a run that holds none says nothing', () => {
    const uncertain = { stepRef: 's1', index: 0, step: plan.steps[0], args: { to: 'bob' }, presentedRef: '0xm', planDigest: '0xp', prompt: { kind: 'effect-uncertain', uncertainty: 'u' }, digest: 'd' };
    const kept = JSON.parse(JSON.stringify(executedOf({ plan, steps: [], receipts: [] }, { uncertain })));
    expect(kept.uncertain).toEqual(uncertain);
    expect(executedOf({ plan, steps: [], receipts: [] }, {})).not.toHaveProperty('uncertain');
  });
  it('NEGATIVE TWIN: a clean run resumed from a row without the field parks its outbound step; from executedOf it sends', async () => {
    const onlySend = plan;
    const old = await resume({ plan: onlySend, completed: [] });
    expect(old.sent).toEqual([]);
    expect(old.r.outcome).toBe('suspended');
    const now = await resume(executedOf({ plan: onlySend, steps: [], receipts: [] }, { untrustedSeen: false }));
    expect(now.r.outcome, now.r.error).toBe('completed');
    expect(now.sent).toEqual(['bob']);
    // and a run that DID see untrusted content stays tainted across the park
    const tainted = await resume(executedOf({ plan: onlySend, steps: [], receipts: [] }, { untrustedSeen: true }));
    expect(tainted.sent).toEqual([]);
  });
});
