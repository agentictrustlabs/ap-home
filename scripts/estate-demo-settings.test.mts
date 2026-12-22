// Spec 448 §D — the demo settings are part of the estate declaration. Run: pnpm exec tsx --test scripts/estate-demo-settings.test.mts
import { test } from 'node:test';
import { DEMO_PERSONAS, SIGNABLE, privateKeyFor } from '../demo/personas.js';
import { privateRosterPath } from './lib/private-roster.js';
import assert from 'node:assert/strict';
import { DEMO_SETTINGS, demoSettingFindings, deployedHomeSettingFindings, deriveHomeVars, deriveVars, deriveVaultVars, readDeclarations, runtimeSettingFindings, setWranglerVar, vaultSettingFindings, wranglerVars, type EstateDeclaration } from './estate-shape.mts';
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

test('a new one-click estate keeps demo access and signing off', () => {
  const d = buildDeclaration({ name: 'Grace Chapel', requestedBy: `0x${'a'.repeat(40)}`, workersSubdomain: 'acct' }) as unknown as EstateDeclaration;
  assert.deepEqual(demoSettingFindings(d), []);
  assert.deepEqual(deriveHomeVars(d), { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false' });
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

const PREV_DM = '0x710cb1bF08C234Df397e0910331e0A29710EF4F7';
const legacyAllowed = { LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind', LEGACY_VAULT_KEY_DELEGATION_MANAGERS: PREV_DM };

test('a production estate that allows pre-reset vault-key bindings fails the shape (spec 448, second live defect)', () => {
  const f = vaultSettingFindings({ ...base, stage: 'production', vaultSettings: legacyAllowed });
  assert.equal(f.length, 1);
  assert.equal(f[0].what, 'vaultSettings.LEGACY_VAULT_KEY_BINDINGS');
  assert.match(f[0].detail, /production/);
  assert.deepEqual(vaultSettingFindings({ ...base, stage: 'production' }), []);
  assert.deepEqual(vaultSettingFindings({ ...base, stage: 'development', vaultSettings: legacyAllowed }, '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490'), []);
});

test('a legacy allowance must name a real previous manager, never the current one; a stray value is a finding', () => {
  const dev = { ...base, stage: 'development' as const };
  assert.equal(vaultSettingFindings({ ...dev, vaultSettings: { LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' } }).length, 1);
  assert.equal(vaultSettingFindings({ ...dev, vaultSettings: { ...legacyAllowed, LEGACY_VAULT_KEY_DELEGATION_MANAGERS: 'nope' } }).length, 1);
  assert.equal(vaultSettingFindings({ ...dev, vaultSettings: legacyAllowed }, PREV_DM.toLowerCase()).length, 1);
  assert.equal(vaultSettingFindings({ ...dev, vaultSettings: { ...legacyAllowed, LEGACY_VAULT_KEY_BINDINGS: 'true' } }).length, 1);
  assert.equal(vaultSettingFindings({ ...dev, vaultSettings: { LEGACY_VAULT_KEY_DELEGATION_MANAGERS: PREV_DM } }).length, 1);
});

test('the declared vault settings are what the vault deploys with: faithnet and impact-agent allow until re-bind, every other estate declares nothing', () => {
  for (const d of readDeclarations()) {
    assert.deepEqual(vaultSettingFindings(d), [], d.id);
    const want = deriveVaultVars(d);
    const vault = wranglerVars('apps/vault/wrangler.toml', d.id);
    assert.equal(vault.LEGACY_VAULT_KEY_BINDINGS, want.LEGACY_VAULT_KEY_BINDINGS, d.id);
    assert.equal(vault.LEGACY_VAULT_KEY_DELEGATION_MANAGERS, want.LEGACY_VAULT_KEY_DELEGATION_MANAGERS, d.id);
    if (d.id === 'faithnet' || d.id === 'impact-agent') assert.deepEqual(want, legacyAllowed, d.id);
    else assert.deepEqual(want, {}, d.id);
  }
});

test('aims-w2 H12 — a demo steward is a development estate\'s alone: refused on production, an address, derived only for development', () => {
  const steward = `0x${'5'.repeat(40)}`;
  const dev = { ...base, stage: 'development' as const, runtimeSettings: { DEMO_APPROVAL_STEWARD: steward } };
  assert.deepEqual(runtimeSettingFindings(dev), []);
  assert.equal(deriveVars(dev).DEMO_APPROVAL_STEWARD, steward);
  const prod = { ...base, stage: 'production' as const, runtimeSettings: { DEMO_APPROVAL_STEWARD: steward } };
  assert.equal(runtimeSettingFindings(prod).length, 1);
  assert.match(runtimeSettingFindings(prod)[0]!.detail, /demo people never live where real people do/);
  assert.equal(deriveVars(prod).DEMO_APPROVAL_STEWARD, undefined, 'never written into a production runtime');
  assert.equal(runtimeSettingFindings({ ...dev, runtimeSettings: { DEMO_APPROVAL_STEWARD: 'steward' } }).length, 1, 'a handle is not an address');
  assert.equal(runtimeSettingFindings({ ...base, runtimeSettings: { DEMO_APPROVAL_STEWARD: steward } }).length, 1, 'no stage declared is not development');
});

test('review B1 — the Home receives the STAGE always and the demo steward only on a development estate that declares one', async () => {
  const { deriveHomeEstateVars } = await import('./estate-shape.mts');
  const steward = `0x${'5'.repeat(40)}`;
  assert.deepEqual(deriveHomeEstateVars({ ...base, stage: 'development', runtimeSettings: { DEMO_APPROVAL_STEWARD: steward.toUpperCase().replace('0X', '0x') } }), { ESTATE_STAGE: 'development', DEMO_APPROVAL_STEWARD: steward });
  // NEGATIVE TWINS: production never gets a steward; an undeclared stage is not development; a non-address is dropped
  assert.deepEqual(deriveHomeEstateVars({ ...base, stage: 'production', runtimeSettings: { DEMO_APPROVAL_STEWARD: steward } }), { ESTATE_STAGE: 'production' });
  assert.deepEqual(deriveHomeEstateVars({ ...base, runtimeSettings: { DEMO_APPROVAL_STEWARD: steward } }), { ESTATE_STAGE: 'undeclared' });
  assert.deepEqual(deriveHomeEstateVars({ ...base, stage: 'development', runtimeSettings: { DEMO_APPROVAL_STEWARD: 'steward' } }), { ESTATE_STAGE: 'development' });
  // and the runtime's vars carry the stage, which its demo-steward rule reads (review F5)
  assert.equal(deriveVars({ ...base, stage: 'development' }).ESTATE_STAGE, 'development');
  assert.equal(deriveVars({ ...base, stage: 'production' }).ESTATE_STAGE, 'production');
});

test('public builders never provision synthetic owners or stewards and local grants stay short-lived', async () => {
  const src = readFileSync(new URL('./estate-oneclick/run.mts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /scripts\/(?:provision-demo-steward|estate-oneclick\/demo-people)\.mts/);
  assert.match(src, /DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false'/);
  const { demoStewardGrantDays } = await import('./estate-shape.mts');
  assert.equal(demoStewardGrantDays(undefined), 30);
  assert.throws(() => demoStewardGrantDays('3650'));
});

test('w2 defect 1 — the pre-reset allowance reaches the runtime and the Home from the SAME declaration, and only on development', async () => {
  const { derivePreResetAllowance, deriveVaultStage, deriveHomeEstateVars } = await import('./estate-shape.mts');
  const dev = { ...base, stage: 'development' as const, vaultSettings: legacyAllowed };
  assert.deepEqual(derivePreResetAllowance(dev), { LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' });
  assert.equal(deriveVars(dev).LEGACY_VAULT_KEY_BINDINGS, 'allow-until-rebind');
  assert.equal(deriveHomeEstateVars(dev).LEGACY_VAULT_KEY_BINDINGS, 'allow-until-rebind');
  // NEGATIVE TWINS: production (which the vault-settings check already fails) never receives it; undeclared is nothing;
  // an undeclared stage is not development; a stray word is not the allowance.
  for (const d of [
    { ...dev, stage: 'production' as const },
    { ...base, stage: 'development' as const },
    { ...base, vaultSettings: legacyAllowed },
    { ...dev, vaultSettings: { ...legacyAllowed, LEGACY_VAULT_KEY_BINDINGS: 'true' } },
  ]) {
    assert.deepEqual(derivePreResetAllowance(d), {}, JSON.stringify(d.stage));
    assert.equal(deriveVars(d).LEGACY_VAULT_KEY_BINDINGS, undefined);
    assert.equal(deriveHomeEstateVars(d).LEGACY_VAULT_KEY_BINDINGS, undefined);
  }
  assert.deepEqual(deriveVaultStage({ ...base, stage: 'production' }), { ESTATE_STAGE: 'production' });
  assert.deepEqual(deriveVaultStage(base), { ESTATE_STAGE: 'undeclared' });
  // and what is declared is what deploys: the vault states its stage, the runtime carries the allowance where declared
  for (const d of readDeclarations()) {
    assert.equal(wranglerVars('apps/vault/wrangler.toml', d.id).ESTATE_STAGE, deriveVaultStage(d).ESTATE_STAGE, d.id);
    assert.equal(wranglerVars('apps/agent-runtime/wrangler.toml', d.id).LEGACY_VAULT_KEY_BINDINGS, derivePreResetAllowance(d).LEGACY_VAULT_KEY_BINDINGS, d.id);
  }
});

test('the release roster is keyless and cannot be selected for signing', () => {
  const publicFile = new URL('../demo/personas.json', import.meta.url).pathname;
  const text = readFileSync(publicFile, 'utf8');
  assert.ok(!/privateKey|mnemonic|0x[a-f0-9]{64}/i.test(text));
  assert.ok(Object.keys(DEMO_PERSONAS).length > 0);
  assert.equal(SIGNABLE.length, 0);
  assert.throws(() => privateKeyFor('alice'), /No private roster/);
  assert.throws(() => privateRosterPath(undefined), /Set ROSTER/);
  assert.throws(() => privateRosterPath(publicFile), /cannot be used/);
});
