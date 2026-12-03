// 2026-12-03 — the audit archive is part of the estate declaration. Run: pnpm exec tsx --test scripts/estate-audit-archive.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditArchiveBucketFor, auditArchiveFindings, deriveAuditRetentionVar, readDeclarations, wranglerR2Bucket, AUDIT_ARCHIVE_BINDING, runtimeAuditArchiveFindings, runtimeAuditArchiveBucketFor, wranglerEnvHas, type EstateDeclaration } from './estate-shape.mts';
import { buildDeclaration } from './estate-oneclick/declaration.mts';

const base: EstateDeclaration = { id: 'x', homeHost: 'www.x.test', zone: 'x.test', town: 'faithchain' };

test('every declared estate names its archive bucket, and the vault binds exactly that bucket', () => {
  const decls = readDeclarations();
  assert.ok(decls.length >= 7);
  for (const d of decls) {
    assert.deepEqual(auditArchiveFindings(d), [], d.id);
    assert.equal(d.auditArchive?.bucket, auditArchiveBucketFor(d.id), d.id);
    assert.equal(wranglerR2Bucket('apps/vault/wrangler.toml', d.id, AUDIT_ARCHIVE_BINDING), d.auditArchive?.bucket, d.id);
  }
  assert.equal(decls.find((d) => d.id === 'faithnet')?.auditArchive?.bucket, 'faithnet-vault-audit-archive');
});

test('a PRODUCTION estate without an archive bucket is a finding; a development one is not', () => {
  assert.equal(auditArchiveFindings({ ...base, stage: 'production' }).length, 1);
  assert.deepEqual(auditArchiveFindings({ ...base, stage: 'development' }), []);
  assert.deepEqual(auditArchiveFindings({ ...base, stage: 'production', auditArchive: { bucket: 'x-vault-audit-archive' } }), []);
});

test('a malformed bucket or a window under 7 days is refused', () => {
  assert.equal(auditArchiveFindings({ ...base, auditArchive: { bucket: 'Bad_Name' } }).length, 1);
  assert.equal(auditArchiveFindings({ ...base, auditArchive: { bucket: 'ok-bucket', retentionDays: 6 } }).length, 1);
  assert.equal(auditArchiveFindings({ ...base, auditArchive: { bucket: 'ok-bucket', retentionDays: 7.5 } }).length, 1);
  assert.deepEqual(auditArchiveFindings({ ...base, auditArchive: { bucket: 'ok-bucket', retentionDays: 7 } }), []);
});

test('the retention window is derived into the vault only when declared', () => {
  assert.deepEqual(deriveAuditRetentionVar(base), {});
  assert.deepEqual(deriveAuditRetentionVar({ ...base, auditArchive: { bucket: 'ok-bucket', retentionDays: 45 } }), { AUDIT_RETENTION_DAYS: '45' });
});

test('a one-click estate is born with its own archive bucket', () => {
  const d = buildDeclaration({ name: 'Grace Chapel', requestedBy: '0x' + '1'.repeat(40), workersSubdomain: 'acct' } as never) as { id: string; auditArchive?: { bucket: string } };
  assert.equal(d.auditArchive?.bucket, `${d.id}-vault-audit-archive`);
});

// aims-w2 H10 — the runtime's audit archive is declared too, in its own bucket.
test('every declared estate names its RUNTIME archive bucket; the runtime binds exactly it, the chain writer and the cron', () => {
  for (const d of readDeclarations()) {
    assert.deepEqual(runtimeAuditArchiveFindings(d), [], d.id);
    assert.equal(d.runtimeAuditArchive?.bucket, runtimeAuditArchiveBucketFor(d.id), d.id);
    assert.equal(wranglerR2Bucket('apps/agent-runtime/wrangler.toml', d.id, AUDIT_ARCHIVE_BINDING), d.runtimeAuditArchive?.bucket, d.id);
    const has = wranglerEnvHas('apps/agent-runtime/wrangler.toml', d.id);
    assert.ok(has.durableObject('AUDIT_CHAIN'), d.id);
    assert.ok(has.cron('17 * * * *'), d.id);
  }
});
test('NEGATIVE TWINS: the runtime archive refuses a window, the vault\'s bucket, a bad name; production must declare one', () => {
  assert.equal(runtimeAuditArchiveFindings({ ...base, stage: 'production' }).length, 1);
  assert.deepEqual(runtimeAuditArchiveFindings({ ...base, stage: 'development' }), []);
  assert.match(runtimeAuditArchiveFindings({ ...base, runtimeAuditArchive: { bucket: 'ok-bucket', retentionDays: 45 } as never })[0]!.detail, /text-binding limit/);
  assert.equal(runtimeAuditArchiveFindings({ ...base, auditArchive: { bucket: 'same-b' }, runtimeAuditArchive: { bucket: 'same-b' } }).length, 1);
  assert.equal(runtimeAuditArchiveFindings({ ...base, runtimeAuditArchive: { bucket: 'Bad_Name' } }).length, 1);
  assert.equal(wranglerEnvHas('apps/agent-runtime/wrangler.toml', 'no-such-env').durableObject('AUDIT_CHAIN'), false);
});
test('the one-click declaration names the runtime archive', () => {
  const d = buildDeclaration({ name: 'Grace Chapel', requestedBy: '0x' + '1'.repeat(40), workersSubdomain: 'acct' } as never) as { id: string; runtimeAuditArchive?: { bucket: string } };
  assert.equal(d.runtimeAuditArchive?.bucket, `${d.id}-runtime-audit-archive`);
});
