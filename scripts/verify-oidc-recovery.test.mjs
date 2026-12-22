import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { verifySnapshot } from './verify-oidc-namespace.mjs';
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
  assert.equal(report.scope, 'current-factory-only');
  for (const field of ['historyChecked', 'independentDerivationVerified', 'accountAccessVerified', 'fullRecoveryVerified', 'authorizedToWrite']) {
    assert.equal(report[field], false);
  }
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
    [[key('1'), account('d')], [key('2'), account('c')]], [first, [key('2'), account('0')]], [first, [key('2'), account('C')]],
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

// Current and historical records may share a digest without sharing an account.
// Both old formats still need to be retained exactly.
const oldChain = [['oidc-sa:10001:' + '1'.repeat(64), account('e')], ['oidc-sa:10001:' + '3'.repeat(64), account('f')]];
const unscoped = [['oidc-sa:' + '3'.repeat(64), account('f')]];
const all = [...bindings, ...oldChain, ...unscoped];
function snapshot(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'namespace-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['active', 'legacy-chain-current', 'legacy-unscoped']) mkdirSync(join(dir, name), { mode: 0o700 });
  const contents = {
    'all-bindings.json': options.original ?? all,
    'active/baseline.json': JSON.parse(baseline),
    'active/restored.json': JSON.parse(options.current ?? restored),
    'legacy-chain-current/baseline.json': oldChain, 'legacy-chain-current/restored.json': options.legacy ?? [...oldChain].reverse(),
    'legacy-unscoped/baseline.json': unscoped, 'legacy-unscoped/restored.json': options.history ?? unscoped,
    'summary.json': { estate: scope.estate, capturedAt: JSON.parse(baseline).capturedAt, total: 5, subjectDigests: 3,
      historicalDigests: 2, accountCount: 4, historicalWithoutActive: 1, activeWithoutHistorical: 1 },
  };
  const dbPath = join(dir, 'local-restore.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE subject_sa_map(binding_name TEXT NOT NULL PRIMARY KEY, account TEXT NOT NULL)');
    const put = db.prepare('INSERT INTO subject_sa_map VALUES (?,?)');
    for (const pair of options.sqlite ?? [...all].reverse()) put.run(...pair);
  } finally { db.close(); }
  chmodSync(dbPath, 0o600);
  const sum = bytes => createHash('sha256').update(bytes).digest('hex');
  const checksums = { 'local-restore.sqlite': sum(readFileSync(dbPath)) };
  for (const [name, data] of Object.entries(contents)) {
    const bytes = Buffer.from(JSON.stringify(data));
    writeFileSync(join(dir, name), bytes, { mode: 0o600 });
    checksums[name] = sum(bytes);
  }
  const index = Buffer.from(JSON.stringify(checksums));
  writeFileSync(join(dir, 'checksums.json'), index, { mode: 0o600 });
  return { dir, pins: { ...scope, count: 2, chainOnly: 2, unscoped: 1, checksumsSha256: sum(index) } };
}

test('matches all three retained generations and SQLite, reports only aggregate evidence', async t => {
  const { dir, pins } = snapshot(t);
  const report = await verifySnapshot(dir, pins);
  assert.deepEqual(report, {
    check: 'offline-oidc-namespace-retention', total: 5, active: 2, chainOnly: 2, unscoped: 1,
    subjectDigests: 3, accountCount: 4, historicalDigests: 2, historicalWithoutActive: 1, activeWithoutHistorical: 1,
    sharedSubjects: 1, sharedWithDifferentAccount: 1, currentFactoryTableMatched: true, historicalTablesMatched: true,
    sqliteTableMatched: true, independentDerivationVerified: false, accountAccessVerified: false,
    fullRecoveryVerified: false, authorizedToWrite: false,
  });
  for (const patch of [{ count: 0 }, { count: 1 }, { chainOnly: 1 }, { unscoped: 0 },
    { checksumsSha256: '0'.repeat(64) }, { chainId: 1 }, { factory: account('0') }, { estate: 'other' }]) {
    await assert.rejects(verifySnapshot(dir, { ...pins, ...patch }));
  }
  writeFileSync(join(dir, 'local-restore.sqlite-wal'), '', { mode: 0o600 });
  await assert.rejects(verifySnapshot(dir, pins));
});

test('refuses partial, malformed or inconsistent snapshots even with regenerated file checksums', async t => {
  for (const patch of [
    { original: bindings }, { original: [] }, { original: [...all, all[0]] },
    { original: [...bindings, ...oldChain, ['oidc-sa:issuer:subject', account('e')]] },
    { original: [...bindings, ...oldChain, ['oidc-sa:10002:' + '3'.repeat(64), account('f')]] },
    { original: [...bindings, ...oldChain, ['oidc-sa:' + '4'.repeat(64), account('f')]] },
    { current: inventory('restored', { bindings: [] }) },
    { current: inventory('approved') }, { current: inventory('restored', { bindings: [bindings[0], [key('2'), account('a')]] }) },
    { legacy: [] }, { history: [] }, { history: [[unscoped[0][0], account('a')]] },
    { sqlite: [] }, { sqlite: bindings }, { sqlite: [...all, [key('9'), account('a')]] },
    { sqlite: [...bindings, ...oldChain, [unscoped[0][0], account('a')]] },
  ]) {
    const { dir, pins } = snapshot(t, patch);
    await assert.rejects(verifySnapshot(dir, pins));
  }
});

test('namespace CLI rejects altered or public evidence without exposing the file path, subject or account', t => {
  const { dir, pins } = snapshot(t);
  const run = status => {
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./verify-oidc-namespace.mjs', import.meta.url)),
      scope.estate, String(scope.chainId), scope.factory, '2', '2', '1', pins.checksumsSha256, dir], { encoding: 'utf8', env: {} });
    assert.equal(cli.status, status);
    for (const marker of [...all.flat(), dir, scope.factory, scope.estate, 'private-marker']) {
      assert(!(cli.stdout + cli.stderr).includes(marker));
    }
  };
  run(0);
  const file = join(dir, 'legacy-unscoped/restored.json');
  chmodSync(file, 0o644);
  run(1);
  chmodSync(file, 0o600);
  writeFileSync(file, 'private-marker');
  run(1);
});

test('coverage distinguishes undeployed, single-credential, policy and spare accounts at one pinned block', async () => {
  const { coverage } = await import('./check-oidc-recovery-coverage.mjs');
  const { hash } = await import('./verify-oidc-recovery.mjs');
  const { toFunctionSelector } = await import('viem');
  const addr = n => '0x' + String(n).repeat(40);
  const scope = { estate: 'synthetic', chainId: 31337, factory: addr(1) };
  const baseline = Buffer.from(JSON.stringify({ ...scope, kind:'baseline', version:1,
    capturedAt:'2026-01-01T00:00:00.000Z', bindings:[3,4,5,6].map(n => ['oidc-sa:31337:' + addr(1) + ':' + String(n).repeat(64), addr(n)]) }));
  const pins = { ...scope, policy: addr(2), generation:5, count:4, baselineSha256:hash(baseline) };
  const word = n => '0x' + BigInt(n).toString(16).padStart(64,'0');
  let changed = false, reads = 0;
  async function rpc(method, args) {
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_blockNumber') return '0x5';
    if (method === 'eth_getBlockByNumber') return { number:'0x5', hash:word(changed ? ++reads : 1) };
    assert.equal(args[1], '0x5');
    if (method === 'eth_getCode') return args[0] === addr(3) ? '0x' : '0x6001';
    assert.equal(method, 'eth_call');
    const { data, to } = args[0];
    if (to === addr(1)) return word(addr(2));
    if (to === addr(2)) return word(data.endsWith(addr(6).slice(2)) ? 1 : 0);
    if (data === toFunctionSelector('passkeyCount()')) return word(to === addr(5) ? 1 : 0);
    return word(to === addr(4) ? 1 : 2);
  }
  assert.deepEqual(await coverage(pins, baseline, rpc), { block:'5', total:4, deployed:3, undeployed:1,
    singleCredential:1, passkeyPresent:1, trusteesPresent:1, otherMode:1, modeZeroWithSpare:1, possessionVerified:false });
  for (const patch of [{ count:3 }, { factory:addr(9) }, { policy:addr(7) }, { generation:3 }, { baselineSha256:'0'.repeat(64) }]) {
    await assert.rejects(coverage({ ...pins, ...patch }, baseline, rpc));
  }
  await assert.rejects(coverage(pins, baseline, async () => undefined));
  changed = true;
  await assert.rejects(coverage(pins, baseline, rpc));
});
