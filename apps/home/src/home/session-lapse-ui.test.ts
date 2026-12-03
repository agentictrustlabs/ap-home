// Deploy record 2026-12-03 (alice-empty-ask-reply.md): the runtime now REFUSES a turn whose Home session leaf lapsed,
// `reason: 'session_leaf_required'`, with words saying "your Home session needs renewing — open your Home". The Ask shows
// those words and the way out — never the generic "That did not go through", never a fallback answer.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../components/portal/ask/AskFlyout.tsx', import.meta.url), 'utf8');
const refusedBranch = src.slice(src.indexOf("if (reply.kind === 'refused') {\n    // Deploy record"), src.indexOf("return <span className=\"muted\">…</span>;"));

describe('a lapsed Home session is said plainly in the Ask', () => {
  it('the refusal with reason session_leaf_required renders its own words and "Open your Home", before any generic branch', () => {
    const lapse = refusedBranch.indexOf('if (sessionLapsed(reply))');
    expect(lapse).toBeGreaterThan(0);
    expect(lapse).toBeLessThan(refusedBranch.indexOf('That did not go through.'));
    expect(refusedBranch).toMatch(/<p>\{reply\.error\}<\/p><a href="\/">Open your Home<\/a>/);
    expect(src).toMatch(/return reply\.reason === 'session_leaf_required';/);
  });
  it('NEGATIVE TWIN: only that reason — the check reads the runtime\'s reason code, not words', () => {
    expect(src).not.toMatch(/sessionLapsed[^\n]*\/session/i);
  });
});
