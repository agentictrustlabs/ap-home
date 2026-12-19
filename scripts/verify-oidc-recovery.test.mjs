import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareRecovery } from './verify-oidc-recovery.mjs';

const scope = { estate: 'example', chainId: 10001, factory: '0x' + 'ab'.repeat(20) };
const key = digit => 'oidc-sa:10001:' + scope.factory + ':' + digit.repeat(64);
const account = digit => '0x' + digit.repeat(40);
const bindings = [[key('1'), account('c')], [key('2'), account('d')]];
const inventory = (kind, changes = {}) => Buffer.from(JSON.stringify({
  version: 1, kind, ...scope, capturedAt: '2026-01-01T00:00:00.000Z', bindings, ...changes,
}));
const baseline = inventory('baseline');
const restored = inventory('restored');
const rederived = inventory('rederived');
const expected = { ...scope, count: 2, sha256: createHash('sha256').update(baseline).digest('hex') };
const verify = (changes = {}, a = baseline, b = restored, c = rederived) => compareRecovery({ ...expected, ...changes }, a, b, c);

test('all subjects agree despite row order and address case, with no mappings in the report', () => {
  const report = verify({}, baseline, inventory('restored', { bindings: [[key('2'), account('D')], bindings[0]] }));
  assert.equal(report.count, 2);
  assert.equal(report.baseline.sha256, expected.sha256);
  for (const marker of [...bindings.flat(), scope.factory, scope.estate]) assert(!JSON.stringify(report).includes(marker));
});

test('requires an independent digest, nonzero population, exact estate, chain and factory', () => {
  for (const patch of [{ sha256: '0'.repeat(64) }, { count: 0 }, { count: 1 }, { estate: 'elsewhere' },
    { chainId: 10002 }, { factory: account('a') }, { factory: account('0') }]) assert.throws(() => verify(patch));
  assert.throws(() => verify({}, Buffer.concat([baseline, Buffer.from(' ')])), /retained digest/);
});

test('rejects missing, extra, duplicate, swapped, mis-scoped and malformed rows in either observation', () => {
  const first = bindings[0];
  for (const rows of [[], [first], [...bindings, [key('3'), account('e')]], [first, first],
    [first, [key('3'), account('d')]], [first, [key('2'), account('e')]],
    [[key('1'), account('d')], [key('2'), account('c')]], [first, [key('2'), account('0')]],
    [first, [key('2').replace('10001', '10002'), account('d')]], [first, [key('2').replace(scope.factory, account('c')), account('d')]],
    [first, ['oidc-sa:subject', account('d')]], [first, [...bindings[1], 'forbidden']]]) {
    assert.throws(() => verify({}, baseline, inventory('restored', { bindings: rows })));
    assert.throws(() => verify({}, baseline, restored, inventory('rederived', { bindings: rows })));
  }
});

test('rejects the wrong source, malformed data, unrelated fields, future dates and observations before backup', () => {
  for (const data of [baseline, restored, Buffer.from('invalid'), inventory('rederived', { subject: 'forbidden' }),
    inventory('rederived', { capturedAt: '2025-01-01T00:00:00.000Z' }), inventory('rederived', { capturedAt: '2999-01-01T00:00:00.000Z' })]) {
    assert.throws(() => verify({}, baseline, restored, data));
  }
});

test('CLI refuses public or linked files, checkout paths and bad rows without disclosing file paths or subject values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['base', 'restore', 'verify'].map(name => join(dir, name));
  [baseline, restored, rederived].forEach((data, i) => writeFileSync(files[i], data, { mode: 0o600 }));
  const call = (paths = files) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./verify-oidc-recovery.mjs', import.meta.url)),
      scope.estate, String(scope.chainId), scope.factory, '2', expected.sha256, ...paths], { env: {}, encoding: 'utf8' });
    for (const marker of [dir, scope.factory, ...bindings.flat(), 'private-marker']) assert(!(result.stdout + result.stderr).includes(marker));
    return result;
  };
  assert.equal(call().status, 0);
  chmodSync(files[1], 0o644);
  assert.equal(call().status, 1);
  chmodSync(files[1], 0o600);
  const link = join(dir, 'private-marker');
  symlinkSync(files[2], link);
  assert.equal(call([files[0], files[1], link]).status, 1);
  writeFileSync(files[2], 'private-marker');
  assert.equal(call().status, 1);
  writeFileSync(files[2], rederived);
  mkdirSync(join(dir, '.git'));
  assert.equal(call().status, 1);
});
