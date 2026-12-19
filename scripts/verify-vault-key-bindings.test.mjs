import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectInventory, inventoryQuery } from './verify-vault-key-bindings.mjs';

// Only synthetic metadata. The test runs the actual migration schemas in memory.
const owner = '0x' + 'ab'.repeat(20);
const other = '0x' + 'cd'.repeat(20);
const digest = '0x' + '12'.repeat(32);
const marker = 'synthetic-CaseSensitive-Reference';
const estate = 'offline-fixture';
function sample() {
  const db = new DatabaseSync(':memory:');
  try {
    for (const file of ['0008_vault_key_bindings.sql', '0016_vault_key_revocations.sql']) {
      db.exec(readFileSync(new URL('../apps/vault/migrations/' + file, import.meta.url), 'utf8'));
    }
    const envelope = JSON.stringify({
      delegator: owner, delegate: other, authority: '0x' + 'ff'.repeat(32), salt: '1',
      caveats: [{ enforcer: other, terms: '0x01' }], signature: '0x03',
    });
    const insert = db.prepare("INSERT INTO vault_key_bindings (owner_address,server_id,vault_id,kms_key_ref,allowed_resources,classification_ceiling,ops,expires_at,authorization_json,authorization_hash,authorization_digest,revoked_at) VALUES (?,?,'vault',?,'[\"vault:notes\"]','internal','[\"read\"]','2030-01-01T00:00:00Z',?,?,?,?)");
    insert.run(owner, 'first', marker, envelope, 'sha256:' + 'a'.repeat(64), digest, '2026-01-01 01:02:03');
    insert.run(owner, 'legacy', marker, envelope, 'sha256:' + 'b'.repeat(64), null, null);
    db.prepare("INSERT INTO vault_key_revocations (auth_digest,owner_address,server_id) VALUES (?,?,'first')").run(digest, owner);
    db.prepare("INSERT INTO vault_key_revoke_nonces (nonce,owner_address) VALUES ('synthetic_nonce_1234',?)").run(owner);
    const results = db.prepare(inventoryQuery(estate)).all();
    return [{ success: true, results }];
  } finally {
    db.close();
  }
}
const bytes = value => Buffer.from(JSON.stringify(value));
function patch(data, kind, change) {
  const row = data[0].results.find(row => row.kind === kind);
  const payload = JSON.parse(row.payload);
  change(payload);
  row.payload = JSON.stringify(payload);
}

test('one SQL snapshot includes every binding column, revocations, spent nonces and a legacy null digest', () => {
  const data = sample();
  assert.deepEqual(inspectInventory(bytes(data), estate), { bindings: 2, revocations: 1, nonces: 1, legacy: 1 });
  const row = JSON.parse(data[0].results.find(r => r.kind === 'bindings').payload);
  assert.equal(row.kms_key_ref, marker);
  assert.equal(Object.keys(row).length, 14);
  assert.throws(() => inspectInventory(bytes(data), 'other-estate'), /header/);
  assert.throws(() => inventoryQuery('bad estate'));
});

for (const [label, corrupt] of [
  ['failed database response', d => { d[0].success = false; }],
  ['old export with no manifest', d => { d[0].results = [{ owner_address: owner }]; }],
  ['empty inventory', d => { d[0].results = []; }],
  ['missing revocation', d => { d[0].results = d[0].results.filter(r => r.kind !== 'revocations'); }],
  ['lost nonce', d => { d[0].results = d[0].results.filter(r => r.kind !== 'nonces'); }],
  ['duplicate primary key', d => { d[0].results.push(d[0].results.find(r => r.kind === 'bindings')); }],
  ['missing digest column', d => patch(d, 'bindings', r => { delete r.authorization_digest; })],
  ['lost key reference', d => patch(d, 'bindings', r => { r.kms_key_ref = ' '; })],
  ['malformed nested authorization', d => patch(d, 'bindings', r => { r.authorization_json = '{'; })],
  ['owner mismatch', d => patch(d, 'bindings', r => { r.owner_address = other; })],
  ['withdrawal references wrong server', d => patch(d, 'revocations', r => { r.server_id = 'another'; })],
  ['wrong count', d => patch(d, 'inventory', r => { r.nonces++; })],
]) {
  test('rejects ' + label, () => {
    const data = sample();
    corrupt(data);
    assert.throws(() => inspectInventory(bytes(data), estate));
  });
}

// The shell is copied into a private disposable tree. Its only PATH entries are
// local utility symlinks and a stub. There is no real pnpm or provider CLI.
test('stub-only exporter writes private files, refuses failure, detects edits and keeps metadata out of output', t => {
  const root = mkdtempSync(join(tmpdir(), 'inventory-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const scripts = join(root, 'scripts');
  const vault = join(root, 'apps/vault');
  const out = join(root, 'private');
  for (const path of [bin, scripts, vault]) mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const name of ['export-vault-key-bindings.sh', 'verify-vault-key-bindings.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(scripts, name));
  }
  for (const tool of ['dirname', 'awk', 'mkdir', 'date', 'mktemp', 'ln', 'rm']) symlinkSync('/usr/bin/' + tool, join(bin, tool));
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(vault, 'wrangler.toml'), '[[env.offline-fixture.d1_databases]]\nbinding = "DB"\n');
  writeFileSync(join(root, 'sample.json'), bytes(sample()), { mode: 0o600 });
  writeFileSync(join(bin, 'pnpm'), [
    '#!/bin/bash', 'set -eu',
    '[[ "$1 $2 $3 $4 $5 $6 $7 $8 $9" == "exec wrangler d1 execute DB --env offline-fixture --remote --json" ]]',
    '[[ "$' + '{10}" == --command && "$' + '{11}" == "$EXPECTED_SQL" ]]',
    'echo "' + marker + '" >&2', '[[ "$REPLY_MODE" != fail ]] || exit 1',
    'if [[ "$REPLY_MODE" == partial ]]; then echo "[{"; else printf "%s" "$(<"$HOME/sample.json")"; fi',
  ].join('\n'), { mode: 0o700 });
  const run = (estateName, mode = 'ok') => spawnSync('/bin/bash', [join(scripts, 'export-vault-key-bindings.sh'), out], {
    cwd: root, encoding: 'utf8',
    env: { PATH: bin, HOME: root, VAULT_D1_ENV: estateName, EXPECTED_SQL: inventoryQuery(estate), REPLY_MODE: mode },
  });
  assert.notEqual(run('').status, 0);
  assert.notEqual(run('unconfigured').status, 0);
  for (const mode of ['partial', 'fail']) {
    const result = run(estate, mode);
    assert.notEqual(result.status, 0);
    assert.deepEqual(readdirSync(out), []);
    assert.ok(!(result.stdout + result.stderr).includes(marker));
  }
  const exported = run(estate);
  assert.equal(exported.status, 0, exported.stderr);
  assert.ok(!(exported.stdout + exported.stderr).includes(marker));
  assert.equal(statSync(out).mode & 0o777, 0o700);
  assert.equal(readdirSync(out).length, 2);
  const file = join(out, readdirSync(out).find(f => f.endsWith('.json')));
  for (const path of [file, file + '.sha256']) assert.equal(statSync(path).mode & 0o777, 0o600);
  const verify = () => spawnSync(process.execPath, [join(scripts, 'verify-vault-key-bindings.mjs'), file, estate], {
    cwd: root, encoding: 'utf8', env: { PATH: bin, HOME: root },
  });
  assert.equal(verify().status, 0);
  chmodSync(file, 0o644);
  assert.notEqual(verify().status, 0);
  chmodSync(file, 0o600);
  writeFileSync(file, readFileSync(file, 'utf8').replace(marker, 'modified'));
  const bad = verify();
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /checksum mismatch/);
  assert.ok(!(bad.stdout + bad.stderr).includes(marker));
});

test('an isolated drill preserves signed records, revocations, nonces and case-sensitive references', async t => {
  const { rehearse } = await import('../apps/vault/scripts/rehearse-key-bindings.mjs');
  const { createHash } = await import('node:crypto');
  const { readPinnedInventory } = await import('./verify-vault-key-bindings.mjs');
  const data = sample();
  const wire = JSON.parse(JSON.parse(data[0].results.find(r => r.kind === 'bindings').payload).authorization_json);
  // Known fixture values for the synthetic sample on 31337, with the demo manager.
  const pin = 'sha256:4eb8794834e36d93d0978eef227e8a61fb780229bb2e7ded92d7ee20418e4f62';
  const signed = '0xda2521bd391063921b41788aaf78d57c0c344547f60310c25e4be7b331e5aca7';
  for (const result of data[0].results.filter(r => r.kind === 'bindings')) {
    const row = JSON.parse(result.payload);
    row.authorization_hash = pin;
    if (row.authorization_digest) row.authorization_digest = signed;
    result.payload = JSON.stringify(row);
  }
  patch(data, 'revocations', row => { row.auth_digest = signed; });
  const dir = mkdtempSync(join(tmpdir(), 'vault-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'records.json');
  const sum = createHash('sha256').update(bytes(data)).digest('hex');
  writeFileSync(file, bytes(data), { mode: 0o600 });
  writeFileSync(file + '.sha256', sum + '\n', { mode: 0o600 });
  assert.throws(() => readPinnedInventory(file, '1'.repeat(64)));
  const input = readPinnedInventory(file, sum);
  const result = await rehearse(input, estate, 31337, other);
  assert.deepEqual(result, { bindings: 2, revocations: 1, nonces: 1, legacy: 1,
    wireHashesChecked: 2, deploymentDigestsChecked: 1,
    restoredInMemory: true, signingAccessVerified: false, decryptionVerified: false });
  await assert.rejects(rehearse(input, estate, 1, other), /digest mismatch/);
  await assert.rejects(rehearse(input, estate, 31337, owner), /digest mismatch/);
  await assert.rejects(rehearse(input, estate, 84532, other), /context/);
  await assert.rejects(rehearse(input, 'wrong', 31337, other), /header/);
  patch(data, 'bindings', row => { row.authorization_json = JSON.stringify({ ...wire, signature: '0x02' }); });
  await assert.rejects(rehearse(bytes(data), estate, 31337, other), /wire hash/);
  writeFileSync(file, bytes(data));
  assert.throws(() => readPinnedInventory(file, sum));
  assert.equal(readdirSync(dir).length, 2);
});

test('AKCS backup detects references or withdrawal history dropped since the previous run', async () => {
  const { continuity } = await import('../apps/vault/scripts/archive-bindings.mjs');
  const data = sample();
  for (const result of data[0].results.filter(row => row.kind === 'bindings')) {
    const row = JSON.parse(result.payload);
    row.kms_key_ref = 'akcs:vault-kek:' + owner;
    result.payload = JSON.stringify(row);
  }
  const previous = continuity(bytes(data));
  assert.throws(() => continuity(bytes(data), previous));
  assert.throws(() => continuity(bytes(data), null, Date.now() + 3600_000));
  assert.throws(() => continuity(bytes(data), null, Date.now() - 3600_000));
  previous.time = '2000-01-01T00:00:00Z';
  assert.deepEqual(continuity(bytes(data), previous).markers, previous.markers);
  for (const kind of ['bindings', 'nonces', 'revocations']) {
    const next = structuredClone(data);
    next[0].results.splice(next[0].results.findIndex(r => r.kind === kind), 1);
    assert.throws(() => continuity(bytes(next), previous));
  }
  patch(data, 'bindings', b => { b.kms_key_ref = 'akcs:vault-kek:' + other; });
  assert.throws(() => continuity(bytes(data), previous));
});

test('backup health rejects missing, stale, corrupted and wrong-estate archives', async t => {
  const { latest, sha } = await import('../apps/vault/scripts/archive-bindings.mjs');
  const root = mkdtempSync(join(tmpdir(), 'binding-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(latest(root, 'test', 30), null);
  const time = new Date(Date.now() - 2 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const folder = join(root, time.replaceAll(':', '-'));
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'receipt.json'), JSON.stringify({ time, markers: ['one'], context: 'test', encrypted: sha('data') }), { mode: 0o600 });
  assert.throws(() => latest(root, 'test', 30));
  writeFileSync(join(folder, 'inventory.gpg'), 'data', { mode: 0o600 });
  assert.equal(latest(root, 'test', 30).time, time);
  assert.throws(() => latest(root, 'test', 1));
  assert.throws(() => latest(root, 'wrong', 30));
  writeFileSync(join(folder, 'inventory.gpg'), 'changed');
  assert.throws(() => latest(root, 'test', 30));
});
