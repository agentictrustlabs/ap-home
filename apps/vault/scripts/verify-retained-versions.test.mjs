import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { reconcileVersions, versionsQuery } from './verify-retained-versions.mjs';

const scope = { estate: 'test', chainId: 31337, server: 'demo-mcp', tenant: 'local' };
const sha = value => createHash('sha256').update(value).digest('hex');
const alice = '0x' + 'a'.repeat(40);
const bob = '0x' + 'b'.repeat(40);
const ref = owner => 'akcs:vault-kek:' + owner;
const akcs = (owner, keyId, version) => ({ owner, keyId, version, ref: ref(owner),
  availableForUnwrap: true, retained: true, restoredReadReceipt: sha(owner + keyId + version) });
const version1 = akcs(alice, 'key-A', '1');
const version2 = akcs(alice, 'key-A', '2');
const other = akcs(bob, 'key-B', '1');

function fixture() {
  const db = new DatabaseSync(':memory:');
  const snapshots = [];
  const captures = new Map();
  const retain = (name) => {
    const rows = db.prepare(versionsQuery(scope)).all();
    const bytes = Buffer.from(JSON.stringify([{ success: true, results: rows }]));
    snapshots.push({ file: name, sha256: sha(bytes) });
    captures.set(name, bytes);
  };
  try {
    for (const m of ['0005_vault_objects.sql','0008_vault_key_bindings.sql']) {
      db.exec(readFileSync(new URL('../migrations/' + m, import.meta.url), 'utf8'));
    }
    for (const owner of [alice, bob]) db.prepare(`INSERT INTO vault_key_bindings
      (owner_address,server_id,vault_id,kms_key_ref,allowed_resources,classification_ceiling,ops,expires_at,authorization_json,authorization_hash)
      VALUES(?,?,'test',?,'[]','internal','[]','test','{}','unused')`).run(owner, scope.server, ref(owner));
    const write = ({ owner, keyId, version }, deleted = false) => db.prepare(`INSERT OR REPLACE INTO vault_objects
      (owner_address,resource,classification,ciphertext_b64,wrapped_dek_b64,crypto_meta,deleted_at)
      VALUES(?,'private-record','internal','private-ciphertext','private-wrapped',?,?)`)
      .run(owner, JSON.stringify({ dekKid: keyId, keyVersion: version }), deleted ? 'retained' : null);
    write(version1);
    write({ owner: 'archived', keyId: 'projects/demo/locations/local/keyRings/old/cryptoKeys/old', version: 'gcp' });
    retain('before.json');
    write(version2);
    write(other, true);
    retain('after.json');
  } finally { db.close(); }
  return {
    captures, read: name => captures.get(name),
    report: { schema:'akcs-restored-versions-v1', ...scope, rootRestoreReceipt: sha('root'),
      databaseRestoreReceipt: sha('database'), snapshots, versions: [version1, version2, other].map(v => ({ ...v })) },
  };
}

test('union covers previous snapshots and retained soft-deleted rows, excluding historic Google records', () => {
  const { report, read, captures } = fixture();
  const checked = reconcileVersions(report, read);
  assert.deepEqual(checked, { snapshots: 2, objectOccurrences: 3, owners: 2, keys: 2, versions: 3,
    inventoryMatched: true, liveServiceChecked: false, decryptionVerified: false });
  for (const bytes of captures.values()) assert.doesNotMatch(bytes.toString(), /private-|projects\/|archived/);
  assert.doesNotMatch(JSON.stringify(checked), /key-A|0xaaa/);
  assert.throws(() => versionsQuery({ ...scope, server: "bad'input" }));
});

for (const [label, mutate] of [
  ['missing prior version', r => r.versions.shift()],
  ['no evidence for retained tombstone', r => r.versions.pop()],
  ['duplicate evidence', r => r.versions.push(r.versions[0])],
  ['unavailable key', r => r.versions[0].availableForUnwrap = false],
  ['not retained', r => r.versions[0].retained = false],
  ['no restore proof', r => delete r.versions[0].restoredReadReceipt],
  ['reused restored read', r => r.versions[0].restoredReadReceipt = r.versions[1].restoredReadReceipt],
  ['root receipt substituted for a read', r => r.versions[0].restoredReadReceipt = r.rootRestoreReceipt],
  ['no root receipt', r => delete r.rootRestoreReceipt],
  ['wrong tenant', r => r.tenant = 'wrong'],
  ['wrong deployment', r => r.chainId++],
  ['wrong purpose', r => r.versions[0].ref = ref(bob)],
  ['empty inventory', r => r.snapshots = []],
  ['relative path', r => r.snapshots[0].file = '../other.json'],
  ['version coercion', r => r.versions[0].version = '01'],
]) test('refuses ' + label, () => {
  const { report, read } = fixture();
  mutate(report);
  assert.throws(() => reconcileVersions(report, read));
});

test('refuses truncated queries, missing bindings and a single key shared by two people', () => {
  const { report, read } = fixture();
  for (const alter of [
    rows => rows.pop(),
    rows => rows[1].payload = JSON.stringify({ ...JSON.parse(rows[1].payload), ref: null }),
    rows => rows[2].payload = JSON.stringify({ ...JSON.parse(rows[2].payload), keyId: 'key-A' }),
  ]) {
    const result = JSON.parse(read('after.json'));
    alter(result[0].results);
    assert.throws(() => reconcileVersions(report, name => name === 'after.json' ? Buffer.from(JSON.stringify(result)) : read(name)));
  }
});

test('CLI verifies independently pinned evidence and reports only counts, even on failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ap-akcs-review-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const { report, captures } = fixture();
  const save = (name, bytes) => {
    writeFileSync(join(dir, name), bytes, { mode: 0o600 });
    writeFileSync(join(dir, name + '.sha256'), sha(bytes) + '\n', { mode: 0o600 });
  };
  const header = JSON.stringify(report);
  save('review.json', header);
  for (const [name, bytes] of captures) save(name, bytes);
  const run = () => spawnSync(process.execPath, [
    fileURLToPath(new URL('./verify-retained-versions.mjs', import.meta.url)), join(dir, 'review.json'), sha(header),
  ], { encoding: 'utf8' });
  const ok = run();
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).versions, 3);
  save('before.json', captures.get('after.json'));
  const failed = run();
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout + failed.stderr + ok.stdout, /0xaaa|key-A|private-|before.json/);
});
