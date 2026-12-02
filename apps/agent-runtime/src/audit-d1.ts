// Durable D1 audit sink for demo-a2a (spec 291 §6c). App-local (backend-specific
// sinks live with the consumer, per the audit package's boundary) but writes the
// SAME `audit_events` schema as demo-mcp, so A2A + MCP audit rows share one
// durable, queryable destination. Two forms: `createD1AuditSink` is best-effort (a write failure logs, never throws);
// `createRequiredD1AuditSink` rejects unless the row was stored (audit H-6) — the one to compose fail-hard.
// Append-only by convention — INSERT only; no UPDATE/DELETE.

import type { AuditEvent, AuditSink } from '@agenticprimitives/audit';

/**
 * THE REQUIRED FORM (audit H-6, spec 448 rule 7): a sink composed as required rejects when nothing was stored. The pinned
 * `@agenticprimitives/audit` has no `durability` mark yet, so the contract here is the one `composeFailHardSinks` reads:
 * the write REJECTS unless D1 reports exactly one row inserted. Compose it with `composeFailHardSinks` for an event whose
 * absence must abort the operation. (When the pin moves to the release with `createRequiredAuditSink`, this becomes its
 * `store` returning `{ stored: true }`.)
 */
export function createRequiredD1AuditSink(db: D1Database, table = 'audit_events'): AuditSink {
  return {
    async write(event: AuditEvent): Promise<void> {
      const r = await insertAuditRow(db, table, event);
      const changes = (r as { meta?: { changes?: number } } | null)?.meta?.changes;
      if (!(r as { success?: boolean } | null)?.success || changes !== 1) throw new Error(`audit event ${event.id} was not stored (changes=${String(changes)})`);
    },
  };
}

function insertAuditRow(db: D1Database, table: string, event: AuditEvent): Promise<unknown> {
  return db
          .prepare(
            `INSERT INTO ${table} (
              id, timestamp, action, outcome, correlation_id,
              actor_type, actor_id, subject_type, subject_id,
              reason, audience, chain_id, digest, context_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            event.id,
            event.timestamp,
            event.action,
            event.outcome,
            event.correlationId ?? null,
            event.actor?.type ?? null,
            event.actor?.id ?? null,
            event.subject?.type ?? null,
            event.subject?.id ?? null,
            event.reason ?? null,
            event.audience ?? null,
            event.chainId ?? null,
            event.digest ?? null,
            event.context ? JSON.stringify(event.context) : null,
          )
          .run();
}

/** The BEST-EFFORT form: telemetry that must never fail an operation. A write failure logs. Never compose this under
 *  `composeFailHardSinks` — it cannot reject, so a fail-hard composition over it would promise what it cannot keep. */
export function createD1AuditSink(db: D1Database, table = 'audit_events'): AuditSink {
  return {
    async write(event: AuditEvent): Promise<void> {
      try {
        await db
          .prepare(
            `INSERT INTO ${table} (
              id, timestamp, action, outcome, correlation_id,
              actor_type, actor_id, subject_type, subject_id,
              reason, audience, chain_id, digest, context_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            event.id,
            event.timestamp,
            event.action,
            event.outcome,
            event.correlationId ?? null,
            event.actor?.type ?? null,
            event.actor?.id ?? null,
            event.subject?.type ?? null,
            event.subject?.id ?? null,
            event.reason ?? null,
            event.audience ?? null,
            event.chainId ?? null,
            event.digest ?? null,
            event.context ? JSON.stringify(event.context) : null,
          )
          .run();
      } catch (e) {
        console.error('[d1-audit-sink a2a] write failed:', e);
      }
    },
  };
}
