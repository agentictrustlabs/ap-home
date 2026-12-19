// Durable D1 audit sink for demo-a2a (spec 291 §6c). App-local (backend-specific
// sinks live with the consumer, per the audit package's boundary) but writes the
// SAME `audit_events` schema as demo-mcp, so A2A + MCP audit rows share one
// durable, queryable destination. Two forms: `createD1AuditSink` is best-effort (a write failure logs, never throws);
// `createRequiredD1AuditSink` rejects unless the row was stored (audit H-6) — the one to compose fail-hard.
// Append-only by convention — INSERT only; no UPDATE/DELETE.

import { asBestEffortAuditSink, createPiiGuardrailSink, createRequiredAuditSink, type AuditEvent, type BestEffortAuditSink, type RequiredAuditSink } from '@agenticprimitives/audit';
import { chainedAuditSinkFor, type ChainedSinkEnv } from './audit-chain.js';

export interface RuntimeAuditEnv extends ChainedSinkEnv {
  DB?: D1Database;
}

/** The same store for action-selective sinks and providers that require a durable sink directly. */
export function requiredRuntimeStore(env: RuntimeAuditEnv): RequiredAuditSink | null {
  if (env.OPS || env.AUDIT_CHAIN) return chainedAuditSinkFor(env);
  return env.DB ? createPiiGuardrailSink(createRequiredD1AuditSink(env.DB), { mode: 'redact' }) : null;
}

// These are the action names emitted by the pinned signing, delegation and
// MCP packages. An authority event must be stored even when this request also
// emits deferred telemetry. Keep the operation-specific spec 450 gates intact.
const REQUIRED_RUNTIME_ACTIONS = new Set([
  'key-custody.sign', 'key-custody.relay.sign', 'credential.issuance-evidence.mint',
  'delegation.mint', 'delegation.revoke', 'delegation.verify.accept',
  'mcp-runtime.service-mac.issue', 'mcp-runtime.service-mac.accept',
  'mcp-runtime.with-delegation.accept', 'mcp-runtime.verify-resource.accept',
  'mcp-runtime.invocation-proof.accept',
  'key_release.approved', 'read',
]);
export function requiresRuntimeAudit(action: string): boolean {
  return REQUIRED_RUNTIME_ACTIONS.has(action);
}

/**
 * THE REQUIRED FORM (audit H-6, spec 448 rule 7): a sink composed as required rejects when nothing was stored. Built on
 * the package's `createRequiredAuditSink`: the store resolves `{ stored: true }` only when D1 reports exactly one row
 * inserted, and rejects otherwise — so `composeFailHardSinks` accepts it and an absent row aborts the operation.
 */
export function createRequiredD1AuditSink(db: D1Database, table = 'audit_events'): RequiredAuditSink {
  return createRequiredAuditSink(async (event: AuditEvent) => {
    const r = (await insertAuditRow(db, table, event)) as { success?: boolean; meta?: { changes?: number } } | null;
    const changes = r?.meta?.changes;
    if (r?.success !== true || changes !== 1) throw new Error(`audit event ${event.id} was not stored (changes=${String(changes)})`);
    return { stored: true } as const;
  });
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

/** The BEST-EFFORT form: telemetry that must never fail an operation. A write failure logs. Marked best-effort, so
 *  `composeFailHardSinks` refuses it at construction — it cannot reject, and a fail-hard composition over it would
 *  promise what it cannot keep. */
export function createD1AuditSink(db: D1Database, table = 'audit_events'): BestEffortAuditSink {
  return asBestEffortAuditSink({
    async write(event: AuditEvent): Promise<void> {
      try {
        await insertAuditRow(db, table, event);
      } catch (e) {
        console.error('[d1-audit-sink a2a] write failed:', e);
      }
    },
  });
}
