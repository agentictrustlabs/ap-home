import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estateSection, updatePlan } from './update.mts';

const toml = (id: string, extra = '') => `[env.other]\nname = "x"\n\n[env.${id}]\nname = "${id}-w"\n[env.${id}.vars]\nA = "1"\n${extra}\n[env.after]\nname = "y"\n`;
test('an estate section runs from its header to the next estate', () => {
  const s = estateSection(toml('e1'), 'e1');
  assert.match(s, /e1-w/); assert.doesNotMatch(s, /name = "y"/); assert.doesNotMatch(s, /name = "x"/);
  assert.equal(estateSection(toml('e1'), 'nope'), '');
});
test('the plan deploys the vault, migrates its database, then the other three, each with the estate env', () => {
  const t = toml('e1');
  const plan = updatePlan({ vault: toml('e1', '[[env.e1.d1_databases]]\ndatabase_name = "e1-vault-db"'), runtime: t, edge: t, homeMcp: t }, 'e1');
  assert.deepEqual(plan.map((s) => s.cwd), ['apps/vault', '.', 'apps/agent-runtime', 'apps/edge', 'apps/home-mcp']);
  assert.ok(plan[1]!.cmd.includes('e1-vault-db'));
  for (const s of plan) assert.ok(s.cmd.includes('--env') && s.cmd.includes('e1'));
});
test('an estate that is not on this branch is refused, not deployed with another\'s settings', () => {
  const t = toml('e1');
  assert.throws(() => updatePlan({ vault: t, runtime: t, edge: t, homeMcp: t }, 'e2'), /no \[env\.e2\]/);
  assert.throws(() => updatePlan({ vault: t, runtime: t, edge: t, homeMcp: t }, 'e1'), /database_name/);
});
