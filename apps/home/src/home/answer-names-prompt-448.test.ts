// Spec 448 rules 4 and 8 (I6) at the pin bump: an answer names the prompt it answers. The loop takes a yes to an outbound
// step only for the disclosure the card showed (`data.disclosure`, as `summary.confirmWith` says), and an effect answer
// only when it names the park's `uncertainty`.
// NEGATIVE TWIN: the Home answered every confirmation `{ stepRef, confirmed: true }`, which the loop does not take for an
// outbound step (it asks again, for ever), and had no answer at all for an effect-uncertain park.
import { describe, it, expect } from 'vitest';
import { answerForPrompt, type AskPrompt } from './ask';

const disclosure = 'sha256-jcs-v1:' + 'ab'.repeat(32);
describe('the answer names the prompt (spec 448 rules 4, 8)', () => {
  it('a yes to an outbound confirmation carries the disclosure it was shown', () => {
    const p: AskPrompt = { kind: 'confirmation', stepRef: 's1', toolId: 'mail.send', prompt: 'send?', summary: { confirmWith: { confirmed: true, data: { disclosure } } } };
    expect(answerForPrompt(p, 's1')).toEqual({ stepRef: 's1', confirmed: true, data: { disclosure } });
  });
  it('a confirmation with no disclosure (a ceremony card) is a plain yes', () => {
    const p: AskPrompt = { kind: 'confirmation', stepRef: 's0', toolId: 'org.join', prompt: 'join?', summary: { ceremony: 'org-join' } };
    expect(answerForPrompt(p, 's0')).toEqual({ stepRef: 's0', confirmed: true });
  });
  it('an effect-uncertain answer names the uncertainty, and is never sent without her choice', () => {
    const p: AskPrompt = { kind: 'effect-uncertain', stepRef: 's2', toolId: 'treasury.payment.execute', prompt: 'did it go?', operationId: 'r:s2', ledger: 'held', why: 'no-reader', uncertainty: 'u-1' };
    expect(answerForPrompt(p, 's2', 'present')).toEqual({ stepRef: 's2', effect: 'present', answers: 'u-1' });
    expect(answerForPrompt(p, 's2', 'absent')).toEqual({ stepRef: 's2', effect: 'absent', answers: 'u-1' });
    expect(() => answerForPrompt(p, 's2')).toThrow();
  });
});
