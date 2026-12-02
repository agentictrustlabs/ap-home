// Spec 448 §D — the demo settings are part of the estate declaration. Run: pnpm exec tsx --test scripts/estate-demo-settings.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SETTINGS, demoSettingFindings, deployedHomeSettingFindings, deriveHomeVars, readDeclarations, type EstateDeclaration } from './estate-shape.mts';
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
