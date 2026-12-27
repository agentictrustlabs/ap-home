import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commands, ensureHomeGate, ensureKeyVault, estateTenantLabel, mintEstateToken, reviewedLegacyTenantLabel } from './kms.mts';
import { loadTown } from './town.mts';
import { RESERVED_IDS } from './declaration.mts';

const { kms } = loadTown('faithchain');
const id = 'river';
const request = { id, requestId: 'req_abc123', requestedBy: 'owner', ownerKey: { n: 'one', e: 'AQAB' } };
const label = estateTenantLabel('ridge', 11, request);
const c = commands(kms, id, id, label);
const state = { tenant: true, label, callers: ['river-runtime', 'river-vault', 'river-home'],
  keys: { 'river-relay': 'r', 'river-interactions-session': 'i', 'river-home-gate': 'h' } };
const status = (s: object) => 'KMS ' + JSON.stringify(s);

test('town, service, request and recipient boundaries', () => {
  for (const key of ['fr-town-2', 'ap-commons', 'front-range-town', 'gateway']) assert.ok(RESERVED_IDS.has(key));
  assert.throws(() => estateTenantLabel(id, 11, request));
  assert.notEqual(label, estateTenantLabel('ridge', 12, request));
  assert.notEqual(label, estateTenantLabel('ridge', 11, { ...request, requestId: 'req_abc124' }));
  assert.notEqual(label, estateTenantLabel('ridge', 11, { ...request, ownerKey: { n: 'two', e: 'AQAB' } }));
});
test('a pre-existing foreign or unlabeled tenant refuses all one-click mutations', () => {
  for (const name of [undefined, id, 'other/' + id, estateTenantLabel('other', 11, request)]) {
    const run = (cmd: string) => {
      assert.equal(cmd, c.status);
      return status({ ...state, label: name, callers: [] });
    };
    assert.throws(() => ensureKeyVault(run, kms, id, label), /operator review/);
    assert.throws(() => ensureHomeGate(run, kms, id, label), /operator review/);
    assert.throws(() => mintEstateToken(run, kms, id, label, 'river-runtime'), /operator review/);
  }
});
test('read back the canonical tenant name after creation before binding any callers', () => {
  const expected = [c.status, c.createTenant, c.status];
  const run = (cmd: string) => {
    assert.equal(cmd, expected.shift());
    return expected.length ? status({ tenant: false }) : status({ ...state, label: 'foreign' });
  };
  assert.throws(() => ensureKeyVault(run, kms, id, label), /operator review/);
  assert.equal(expected.length, 0);
});
test('new estate binds after confirmation and retries keep the same keys', () => {
  let created = false;
  const callers: string[] = [];
  const run = (cmd: string) => {
    if (cmd === c.status) return status({ ...state, tenant: created, callers });
    if (cmd === c.createTenant) created = true;
    else if (cmd === c.bindVault) callers.push('river-vault');
    else if (cmd === c.bindRuntime) callers.push('river-runtime');
    else if (cmd === c.bindHome) callers.push('river-home');
    else assert.fail('unexpected write');
    return '';
  };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(ensureKeyVault(run, kms, id, label), { relay: 'r', interactions: 'i' });
    assert.equal(ensureHomeGate(run, kms, id, label), 'h');
  }
  assert.equal(callers.length, 3);
});
test('a legacy tenant is used only under the operator’s exact review, and never created', () => {
  const legacy = 'ridge/' + id;
  assert.equal(reviewedLegacyTenantLabel('ridge', id, legacy), legacy);
  for (const wrong of [id, 'other/' + id, 'ridge/other', label, legacy + ' ', 'Ridge/' + id, ''])
    assert.throws(() => reviewedLegacyTenantLabel('ridge', id, wrong), /ESTATE_REVIEWED_LEGACY_TENANT/);
  assert.throws(() => reviewedLegacyTenantLabel(id, id, id + '/' + id), /ESTATE_REVIEWED_LEGACY_TENANT/);
  const lc = commands(kms, id, id, legacy);
  // The key service reports that very name: the existing tenant's callers mint.
  const reads = (name: string | undefined) => (cmd: string) => { assert.equal(cmd, lc.status); return status({ ...state, label: name }); };
  assert.equal(ensureHomeGate(reads(legacy), kms, id, legacy), 'h');
  assert.deepEqual(ensureKeyVault(reads(legacy), kms, id, legacy), { relay: 'r', interactions: 'i' });
  // Any other name there still refuses, the request's own label included; so does a request run against the legacy tenant.
  for (const name of [undefined, id, 'other/' + id, label]) {
    assert.throws(() => ensureHomeGate(reads(name), kms, id, legacy), /operator review/);
    assert.throws(() => mintEstateToken(reads(name), kms, id, legacy, 'river-runtime'), /operator review/);
  }
  assert.throws(() => mintEstateToken(reads(legacy), kms, id, label, 'river-runtime'), /operator review/);
  // No tenant there: nothing is created under a legacy label.
  const absent = (cmd: string) => { assert.equal(cmd, lc.status); return status({ tenant: false }); };
  assert.throws(() => ensureKeyVault(absent, kms, id, legacy), /never creates one/);
});
