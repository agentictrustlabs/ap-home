// REVIEW L-3: an invoker of a counted (mandated, off-chain) step that throws BEFORE acting used to park the step
// "effect-uncertain" — and "it did not happen" re-ran it once, after which the signed step could never run again. Every
// guard in the runtime's invokers that provably fires before any effect (configuration absent, no person on the run, a
// party that does not resolve or is not the mandate's delegator, an amount that is not one) now throws `NotPerformed`, so
// the attempt is released and the run fails plainly. A failure after a write may have left stays a plain Error (parks).
import { describe, it, expect } from 'vitest';
import { NotPerformed, runIntent, createRuleBasedPlanner, type MandateVerifier } from '@agenticprimitives/orchestration';
import { createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { messageInvoker, fundingAmount, topicPostInvoker } = await import('../src/harness-run.js');

const ctx = { step: { id: 's0', toolId: 'messaging.direct.send', args: {} }, index: 0, intent: { goal: 'x' }, operationId: 'r:s0' } as never;
describe('pre-effect refusals are NotPerformed (REVIEW L-3)', () => {
  it('unwired messaging, an unwired topic post, and a non-amount are NotPerformed', async () => {
    await expect(messageInvoker({} as never, { ref: '0x', wire: {} } as never, undefined, undefined)('messaging.direct.send', {}, ctx)).rejects.toBeInstanceOf(NotPerformed);
    await expect(topicPostInvoker({} as never, { ref: '0x', wire: {} } as never, undefined, undefined)('messaging.topic.post', {}, ctx)).rejects.toBeInstanceOf(NotPerformed);
    expect(() => fundingAmount({ usdc: 'twelve' })).toThrow(NotPerformed);
  });
  it('NEGATIVE TWIN: under a counted mandate, such a refusal FAILS the run and releases the slot (a plain Error parks effect-uncertain)', async () => {
    const run = async (err: Error) => {
      const uses = createMemoryMandateUseLedger();
      const verifier = {
        async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: '0xm', intentDigest: '0xi', evaluatedAt: 0 } } as never; },
        begin: async (r) => uses.begin({ mandateRef: '0x' + '1'.repeat(64), stepNonce: '0x' + '2'.repeat(64), holder: r.step.runRef, attempt: r.attempt, at: 0 }) as never,
        complete: async (r) => uses.complete({ mandateRef: '0x' + '1'.repeat(64), stepNonce: '0x' + '2'.repeat(64), holder: r.step.runRef, attempt: r.attempt }),
        release: async (r) => uses.release({ mandateRef: '0x' + '1'.repeat(64), stepNonce: '0x' + '2'.repeat(64), holder: r.step.runRef, attempt: r.attempt }),
      } satisfies MandateVerifier;
      return runIntent({ goal: 'send' }, { planner: createRuleBasedPlanner([{ match: () => true, steps: [{ id: 's0', toolId: 'm', args: {} }] }]), tools: [{ id: 'm', description: 'm', capability: { id: 'messaging.direct.send', action: 'send' }, risk: 'medium', inputSchema: { type: 'object', properties: {} } }], runRef: 'r1', presented: { ref: '0xm', wire: {} }, invoke: async () => { throw err; }, ports: { mandateVerifier: verifier } });
    };
    expect((await run(new NotPerformed('messaging is not wired on this agent'))).outcome).toBe('failed');
    const plain = await run(new Error('messaging is not wired on this agent'));
    expect(plain.outcome).toBe('suspended');
    expect((plain as { prompt?: { kind?: string } }).prompt?.kind).toBe('effect-uncertain');
  });
});
