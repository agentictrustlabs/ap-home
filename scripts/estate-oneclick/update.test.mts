import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estateSection, townSettingsEdit, updatePlan } from './update.mts';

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

// THE TOWN'S PAYMASTER SERVICE on a built estate (ERC-7677): what the town's signed record says, in this estate's runtime only.
const gen5 = (verifyingSigner?: string) => ({ contractsGeneration: 5, ...(verifyingSigner ? { verifyingSigner } : {}) });
const SIGNER = '0x' + 'ab'.repeat(20);
test('a record with a paymaster verifying signer sets PAYMASTER_SERVICE in this estate\'s runtime vars, and only there', () => {
  const t = toml('e1') + '[env.e2.vars]\nA = "2"\n';
  const { toml: out, changed } = townSettingsEdit(t, 'e1', gen5(SIGNER));
  assert.deepEqual(changed, ['PAYMASTER_SERVICE: <unset> → chain-gateway']);
  assert.match(estateSection(out, 'e1'), /^PAYMASTER_SERVICE = "chain-gateway"$/m);
  assert.doesNotMatch(estateSection(out, 'e2'), /PAYMASTER_SERVICE/);
  assert.match(estateSection(out, 'e1'), /^A = "1"$/m);
  assert.deepEqual(townSettingsEdit(out, 'e1', gen5(SIGNER)).changed, [], 'already as the record says: nothing changes');
});
test('a record without one (or a zero one) removes it; an estate not on this branch is refused', () => {
  const set = townSettingsEdit(toml('e1'), 'e1', gen5(SIGNER)).toml;
  for (const dep of [gen5(), gen5('0x' + '0'.repeat(40)), { contractsGeneration: 4, verifyingSigner: SIGNER }]) {
    const { toml: out, changed } = townSettingsEdit(set, 'e1', dep);
    assert.deepEqual(changed, ['PAYMASTER_SERVICE: chain-gateway → <unset>']);
    assert.doesNotMatch(out, /PAYMASTER_SERVICE/);
  }
  assert.throws(() => townSettingsEdit(toml('e1'), 'e9', gen5(SIGNER)), /no \[env\.e9\.vars\]/);
});
