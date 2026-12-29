// AN APP'S SCREEN WAITS ONLY FOR WHAT IT SHOWS. Measured 2026-12-29 at the Seed Reader: a first load took 12.5 s, most of
// it private reads made one after another, several of which a screen's own rows never use.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const between = (from: string, to: string) => { const i = src.indexOf(from); expect(i).toBeGreaterThan(0); return src.slice(i, src.indexOf(to, i)); };

describe('a screen plan at the ask door', () => {
  const reads = between('const [addresseeKind, askerRecords, budgetRefusal] = await Promise.all([', 'if (budgetRefusal)');
  it("does not read the asker's conversation, facts or preferences", () => {
    expect(reads).toContain("screenTurn ? ({} as Record<string, unknown>) : marks.time('read:asker-records'");
  });
  it('reads the playbook beside the budget, not after it', () => {
    expect(reads).toContain("subjectRecordReader(askDeps, () => undefined)?.(addressee, 'archetype.assignment')");
    expect(reads).toContain('budgetGate,');
  });
  it('is judged by the budget and the app policy as before', () => {
    expect(src.indexOf('if (budgetRefusal) return budgetRefusal;')).toBeGreaterThan(src.indexOf('budgetGate,\n'));
    expect(src).toMatch(/const screenTurn = !!body\.plan && body\.rowsOnly === true;/);
    expect(src.match(/const screenTurn =/g)).toHaveLength(1);
  });
  it('never proposes a memory from facts it did not read', () => {
    expect(src).toContain('ownAgent && !screenTurn ? factsOf(memoryRaw) : null');
  });
  it('looks up the two notes beside an answer unless an app or a background read asked', () => {
    expect(src).toContain('const notes = !(screenTurn && (viaApp || body.background));');
  });
});

it('letting an app read warms the agent only after the grant was accepted', () => {
  const route = between("app.all('/interactions/:principal/:op'", "app.post('/custody/oidc/activate-vault'");
  expect(route).toContain("if (op === 'readgrant.put' && answered.ok) c.executionCtx.waitUntil(warmAgent(");
  expect(route.indexOf('selectsPersonSession')).toBeLessThan(route.indexOf('warmAgent('));
});
