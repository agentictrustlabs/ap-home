// Audit 2026-12-02 T3-8 (spec 448 §0) at the pin bump: the a2a gate now accepts ONLY this agent's own grants unless a
// skill is named. The skills that act on a SENDER's records (inbox delivery, a member's consult, a content request, a
// granted Library read, the application, echo/orchestrate) take another delegator's grant, named — so delivery keeps
// working — and every other skill stays on the default, so a stranger's grant naming this agent opens no task.
// NEGATIVE TWIN: before the pin bump nothing was passed (`acceptDelegator` absent), which under the new package refuses
// `messaging.deliver` from any sender — every Home-to-Home message — while the old package accepted every skill.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { acceptDelegatorFor, ACCEPTS_OTHER_DELEGATORS } from '../src/a2a-task-do.js';


describe('whose grant a task runs under (audit T3-8, spec 448 §0)', () => {
  it('a sender\'s own grant opens messaging.deliver, interactions.respond, the consult and the content request', () => {
    for (const skill of ['messaging.deliver', 'interactions.respond', 'interactions.deliverCredential', 'org.apply']) {
      expect(ACCEPTS_OTHER_DELEGATORS.has(skill)).toBe(true);
      expect(acceptDelegatorFor(skill)).toBe('any');
    }
  });
  it('any other skill — the relay, a run, a skill registered tomorrow — takes only this agent\'s own grant', () => {
    for (const skill of ['archetype.relay', 'harness.ask', 'endeavor.request', 'some.future.skill']) {
      expect(acceptDelegatorFor(skill)).toBeUndefined();
    }
  });
  it('the task agent is built with this policy (the package default would refuse every sender\'s delivery)', () => {
    const src = readFileSync(new URL('../src/a2a-task-do.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/createA2aAgent\(\{[\s\S]*acceptDelegator: acceptDelegatorFor,[\s\S]*handlers: observedActs\(auditedIngress\(ownGrantByDefault/);
  });
});
