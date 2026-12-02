// Spec 448 §D — the demo settings are part of the estate declaration. Run: pnpm exec tsx --test scripts/estate-demo-settings.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SETTINGS, demoSettingFindings, deployedHomeSettingFindings, deriveHomeVars, deriveVars, readDeclarations, runtimeSettingFindings, setWranglerVar, wranglerVars, type EstateDeclaration } from './estate-shape.mts';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDeclaration } from './estate-oneclick/declaration.mts';

const base: EstateDeclaration = { id: 'x', homeHost: 'www.x.test', zone: 'x.test', town: 'faithchain' };

test('every existing estate is declared development with both demo settings on (spec 448 §D)', () => {
  const decls = readDeclarations();
  assert.ok(decls.length >= 7);
  for (const d of decls) {
    assert.deepEqual(demoSettingFindings(d), [], d.id);
    assert.equal(d.stage, 'development', d.id);
    assert.deepEqual(deriveHomeVars(d), { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true' }, d.id);
  }
});

test('a one-click estate is declared development with both demo settings on', () => {
  const d = buildDeclaration({ name: 'Grace Chapel', requestedBy: `0x${'a'.repeat(40)}`, workersSubdomain: 'acct' }) as unknown as EstateDeclaration;
  assert.deepEqual(demoSettingFindings(d), []);
  assert.deepEqual(deriveHomeVars(d), { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true' });
});

test('a production estate with either demo setting "true" fails the shape (spec 448 §P)', () => {
  for (const k of DEMO_SETTINGS) {
    const d = { ...base, stage: 'production' as const, homeSettings: { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false', [k]: 'true' } };
    const f = demoSettingFindings(d);
    assert.equal(f.length, 1);
    assert.equal(f[0].what, `homeSettings.${k}`);
    // and the Home never receives it on
    assert.equal(deriveHomeVars(d)[k], 'false');
  }
  assert.deepEqual(demoSettingFindings({ ...base, stage: 'production', homeSettings: { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false' } }), []);
});

test('an undeclared stage or a value that is not exactly "true"/"false" is a finding', () => {
  assert.ok(demoSettingFindings(base).some((f) => f.what === 'stage'));
  const f = demoSettingFindings({ ...base, stage: 'development', homeSettings: { DEMO_PERSONAS_ENABLED: ' true ', DEMO_PERSONA_SYSTEM_SIGNING: 'TRUE' } });
  assert.deepEqual(f.map((x) => x.what).sort(), ['homeSettings.DEMO_PERSONAS_ENABLED', 'homeSettings.DEMO_PERSONA_SYSTEM_SIGNING']);
});

test('a deployed Home is compared with the declaration, and each drift names the command that writes it (HOME-integration item 6)', () => {
  const d = { ...base, id: 'faithnet', stage: 'development' as const, homeSettings: { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true' } };
  assert.deepEqual(deployedHomeSettingFindings(d, { DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true' }, 'https://h'), []);
  const off = deployedHomeSettingFindings(d, { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'true' }, 'https://h');
  assert.equal(off.length, 1);
  assert.equal(off[0].what, 'deployed DEMO_PERSONAS_ENABLED');
  assert.match(off[0].detail, /npx tsx scripts\/estate-oneclick\/demo-people\.mts --estate faithnet --redeploy/);
  const silent = deployedHomeSettingFindings(d, undefined, 'https://h');
  assert.equal(silent.length, 1);
  assert.match(silent[0].detail, /reports no demo settings/);
});

test('the session cut-over is part of the declaration: deriveVars writes it into the runtime\'s vars (REVIEW2 HOME-integration B2)', () => {
  const d = buildDeclaration({ name: 'Grace Chapel', requestedBy: `0x${'a'.repeat(40)}`, workersSubdomain: 'acct' }) as unknown as EstateDeclaration;
  const at = d.runtimeSettings?.SESSION_PROVENANCE_CUTOVER ?? '';
  assert.match(at, /^\d{10}$/);
  assert.deepEqual(runtimeSettingFindings(d), []);
  assert.equal(deriveVars(d).SESSION_PROVENANCE_CUTOVER, at);
  // Undeclared: nothing derived (an existing estate until estate-session-cutover.mts declares it).
  assert.equal(deriveVars(base).SESSION_PROVENANCE_CUTOVER, undefined);
});

test('a cut-over the runtime would not parse as unix seconds is a finding — it would sign every person out (REVIEW2 HOME-integration B2)', () => {
  for (const v of ['2026-12-02T10:00:00Z', ' 1764669600', 'soon', '']) {
    assert.equal(runtimeSettingFindings({ ...base, runtimeSettings: { SESSION_PROVENANCE_CUTOVER: v } }).length, 1, JSON.stringify(v));
  }
});

test('setWranglerVar writes the declared value into [env.<id>.vars], adding or replacing it, and nothing else (REVIEW2 HOME-integration B2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-'));
  const toml = join(dir, 'wrangler.toml');
  const original = '[env.x]\nname = "x"\n\n[env.x.vars]\nESTATE_ID = "x"\nCHAIN_ID = "34348"\n\n[env.x.durable_objects]\nbindings = []\n\n[env.y.vars]\nESTATE_ID = "y"\n';
  writeFileSync(toml, original);
  assert.deepEqual(setWranglerVar(toml, 'x', 'SESSION_PROVENANCE_CUTOVER', '1764669600'), { before: undefined, changed: true });
  assert.deepEqual(wranglerVars(toml, 'x'), { ESTATE_ID: 'x', CHAIN_ID: '34348', SESSION_PROVENANCE_CUTOVER: '1764669600' });
  assert.deepEqual(wranglerVars(toml, 'y'), { ESTATE_ID: 'y' });
  assert.deepEqual(setWranglerVar(toml, 'x', 'SESSION_PROVENANCE_CUTOVER', '1764670000'), { before: '1764669600', changed: true });
  assert.equal(wranglerVars(toml, 'x').SESSION_PROVENANCE_CUTOVER, '1764670000');
  assert.match(readFileSync(toml, 'utf8'), /\[env\.x\.durable_objects\]\nbindings = \[\]/);
  assert.throws(() => setWranglerVar(toml, 'z', 'SESSION_PROVENANCE_CUTOVER', '1'), /no \[env\.z\.vars\]/);
});

test('the per-person deploy cap is part of the declaration: builders declare 50, deriveVars writes it, a value the runtime would not read is a finding (REVIEW2 HOME-integration Q1)', () => {
  const d = buildDeclaration({ name: 'Grace Chapel', requestedBy: `0x${'a'.repeat(40)}`, workersSubdomain: 'acct' }) as unknown as EstateDeclaration;
  assert.equal(d.runtimeSettings?.SESSION_DEPLOY_DAILY_CAP, '50');
  assert.deepEqual(runtimeSettingFindings(d), []);
  assert.equal(deriveVars(d).SESSION_DEPLOY_DAILY_CAP, '50');
  assert.equal(deriveVars(base).SESSION_DEPLOY_DAILY_CAP, undefined);
  for (const v of ['0', '-1', 'fifty', '', '1e3', '2.5']) {
    assert.equal(runtimeSettingFindings({ ...base, runtimeSettings: { SESSION_DEPLOY_DAILY_CAP: v } }).length, 1, JSON.stringify(v));
  }
  assert.deepEqual(runtimeSettingFindings({ ...base, runtimeSettings: { SESSION_DEPLOY_DAILY_CAP: '200' } }), []);
});
