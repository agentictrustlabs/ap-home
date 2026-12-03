// REVIEW L-1: an ask-as-me client (an app delegation) could answer an effect-uncertain park `absent` and buy one more
// performance. Only her voice at her Home resolves it: the /harness/ask door drops `effect` answers from any turn that came
// through an app delegation (home-mcp drops them too).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { suppliedWithoutEffect } = await import('../src/index.js');

describe('effect answers come only from her Home session (REVIEW L-1)', () => {
  it('drops an effect answer and keeps the rest', () => {
    const s = [{ stepRef: 's0', effect: 'absent', answers: 'u' }, { stepRef: 's1', confirmed: true }];
    expect(suppliedWithoutEffect(s)).toEqual([s[1]]);
  });
  it('NEGATIVE TWIN: the door applies it to an app-delegation turn (the turn merged its supplied answers as given before)', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/const suppliedHere = body\.supplied \? \(viaApp\?\.ok \? suppliedWithoutEffect\(/);
    expect(src).toMatch(/const turn = mergeTurn\(stored, \{[^\n]*supplied: suppliedHere/);
  });
});
