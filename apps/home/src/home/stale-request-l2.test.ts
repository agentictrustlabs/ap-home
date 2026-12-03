// REVIEW L-2: an authority request parked before the pin bump under the retired `H-4/handoff-pin` names no plan; the Home
// refuses to sign it ("nothing was signed") and the run dead-ended for 30 minutes. The flyout now recognises such a request
// and asks the same run again — her agent re-derives a plan-bound request from the checkpoint's plan (a specialist's step
// in the member form) — instead of signing or stopping. The predicate it uses:
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { isPlanBound } from './ask';

describe('a request from before the update is asked again, never signed (REVIEW L-2)', () => {
  it('a requirement without a plan digest is not plan-bound; one with it is', () => {
    expect(isPlanBound({})).toBe(false);
    expect(isPlanBound({ planDigest: '0x12' } as never)).toBe(false);
    expect(isPlanBound({ planDigest: `0x${'ab'.repeat(32)}` } as never)).toBe(true);
  });
  it('NEGATIVE TWIN: the grant handler re-asks the run before any signature is requested', () => {
    const src = readFileSync(new URL('../components/portal/ask/AskFlyout.tsx', import.meta.url), 'utf8');
    const grant = src.slice(src.indexOf('const grant = async'), src.indexOf('/** Answer a prompt.'));
    const reAsk = grant.indexOf('if (!isPlanBound(reply.requirement))');
    expect(reAsk).toBeGreaterThan(0);
    expect(reAsk).toBeLessThan(grant.indexOf('signAs(reply.delegator)'));
  });
});
