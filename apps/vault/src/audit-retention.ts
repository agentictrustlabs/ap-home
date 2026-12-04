// AUDIT RETENTION for the VAULT's `audit_events` (2026-12-03 incident: faithnet's vault D1 reached the 10 GB cap on 9.6M
// append-only audit rows; the audit sink fails hard, so every vault operation was denied).
//
// The job itself — archive, read back, hash-linked manifest, delete by archived ids, chain-slot claim, size alarm, the
// `/health` summary — is ONE implementation shared with the agent runtime: `@ap-home/shared/audit-retention`. This file
// only says what is the vault's: its archive format (the manual archive's, so the first run links to
// `cutoff-2026-11-03T22-15-00.000Z.json`), its columns, its log prefix and how its own audit rows are written.
import { buildEvent, type AuditEvent } from '@agenticprimitives/audit';
import {
  runAuditRetentionFor, retentionHealthFor, BASE_AUDIT_COLUMNS,
  type RetentionTable, type RetentionOptions, type RetentionStatus, type RetentionDb, type RetentionBucket,
} from '@ap-home/shared/audit-retention';
import { createD1AuditSink } from './db';
import { withPosture } from './audit-posture';

export {
  AUDIT_RETENTION_DAYS_DEFAULT, AUDIT_RETENTION_MIN_DAYS, PART_MAX_ROWS, PART_MAX_ROWID_SPAN, DELETE_BATCH, MAX_PARTS_PER_RUN,
  D1_CAP_BYTES, SIZE_WARN_RATIO, SIZE_ERROR_RATIO, MANIFEST_PREFIX, PARTS_PREFIX, STATUS_KEY, CLAIM_PREFIX, CLAIM_STALE_MS,
  HEALTH_STALE_MS, HEALTH_CACHE_MS, sha256Hex, gzipBytes, gunzipBytes, resolveRetentionDays, cutoffFor, manifestKeyFor,
  readDatabaseSize, resetHealthCache,
} from '@ap-home/shared/audit-retention';
export type { RetentionOutcome, RetentionStatus, RetentionOptions, SizeReading } from '@ap-home/shared/audit-retention';

export const ARCHIVE_FORMAT = 'agenticprimitives.vault.audit-archive/v1';

export interface RetentionEnv {
  DB: D1Database;
  /** The estate's archive bucket (declaration `auditArchive.bucket`). Absent ⇒ the job does not prune. */
  AUDIT_ARCHIVE?: R2Bucket;
  AUDIT_RETENTION_DAYS?: string;
  ESTATE_ID?: string;
  AKCS_TENANT_ID?: string;
}

function vaultTable(db: D1Database): RetentionTable {
  return {
    format: ARCHIVE_FORMAT,
    logPrefix: 'vault.audit-retention',
    columns: BASE_AUDIT_COLUMNS,
    databaseBinding: 'DB',
    job: 'apps/vault/src/audit-retention.ts',
    emitAudit: async (e) => {
      await withPosture(createD1AuditSink(db)).write(buildEvent({ action: e.action, outcome: e.outcome, actor: { type: 'service', id: 'audit-retention' }, reason: e.reason, context: e.context } as Parameters<typeof buildEvent>[0]) as AuditEvent);
    },
  };
}

export function runAuditRetention(env: RetentionEnv, opts: RetentionOptions = {}): Promise<RetentionStatus> {
  return runAuditRetentionFor(vaultTable(env.DB), {
    db: env.DB as unknown as RetentionDb,
    ...(env.AUDIT_ARCHIVE ? { bucket: env.AUDIT_ARCHIVE as unknown as RetentionBucket } : {}),
    ...(env.AUDIT_RETENTION_DAYS !== undefined ? { retentionDays: env.AUDIT_RETENTION_DAYS } : {}),
    estate: env.ESTATE_ID ?? env.AKCS_TENANT_ID ?? null,
  }, opts);
}

export function retentionHealth(env: Partial<RetentionEnv>, nowMs: number = Date.now()): Promise<Record<string, unknown>> {
  return retentionHealthFor({ format: ARCHIVE_FORMAT }, {
    ...(env.AUDIT_ARCHIVE ? { bucket: env.AUDIT_ARCHIVE as unknown as RetentionBucket } : {}),
    ...(env.AUDIT_RETENTION_DAYS !== undefined ? { retentionDays: env.AUDIT_RETENTION_DAYS } : {}),
  }, nowMs);
}
