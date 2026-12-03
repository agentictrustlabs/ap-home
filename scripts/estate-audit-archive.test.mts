// 2026-12-03 — the audit archive is part of the estate declaration. Run: pnpm exec tsx --test scripts/estate-audit-archive.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditArchiveBucketFor, auditArchiveFindings, deriveAuditRetentionVar, readDeclarations, wranglerR2Bucket, AUDIT_ARCHIVE_BINDING, type EstateDeclaration } from './estate-shape.mts';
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
