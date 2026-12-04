// AIMS M14 + M15 as an estate's two Workers report them on their unauthenticated `/health` (aims-w2 H16).
//   runtime `auditStore`   (apps/agent-runtime/src/audit-chain.ts runtimeAuditHealth): the REQUIRED store is bound, the
//                          chain object answers with an anchored head and no anchor error, retention ran and is not stale.
//   vault `auditRetention` (@ap-home/shared/audit-retention retentionHealthFor): the archive bucket is bound, the window is
//                          valid, the last run did not fail and is not stale.
// A field that is missing is a failure, never a pass: the judge reads only what the Worker says.
export interface AuditHealthVerdict { ok: boolean; failures: string[] }
type O = Record<string, unknown>;
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null);

function retentionFailures(r: O, who: string): string[] {
  const out: string[] = [];
  if (r.bucketBound !== true) out.push(`${who}: no archive bucket bound`);
  if (obj(r.retentionDays)?.ok !== true) out.push(`${who}: retention window not valid (${JSON.stringify(r.retentionDays ?? null)})`);
  if (r.stale !== false) out.push(`${who}: retention is stale or never ran (stale=${JSON.stringify(r.stale ?? null)})`);
  const last = obj(r.lastRun);
  if (!last) out.push(`${who}: no retention run recorded`);
  else if (last.outcome === 'failed' || last.error) out.push(`${who}: last retention run failed at ${String(last.at)}: ${String(last.error ?? last.outcome).slice(0, 160)}`);
  if (obj(r.size)?.level === 'error') out.push(`${who}: over 90% of the D1 cap`);
  return out;
}

export function judgeRuntimeAuditStore(auditStore: unknown): AuditHealthVerdict {
  const a = obj(auditStore);
  if (!a) return { ok: false, failures: ['runtime: /health carries no auditStore'] };
  const out: string[] = [];
  if (a.red !== null) out.push(`runtime: ${String(a.red ?? 'auditStore.red missing')}`);
  const store = obj(a.store);
  if (store?.bound !== true) out.push('runtime: the required audit store is not bound');
  if (store?.chained !== true) out.push('runtime: the audit store is not hash-chained');
  const chain = obj(a.chain);
  if (chain?.reachable !== true) out.push('runtime: the audit chain object does not answer');
  if (chain && chain.anchorError !== null) out.push(`runtime: anchor error ${JSON.stringify(chain.anchorError ?? 'missing')}`);
  const head = obj(chain?.head);
  if (!head || typeof head.seq !== 'number' || !/^[0-9a-f]{64}$/.test(String(head.entryHash))) out.push('runtime: no anchored chain head');
  out.push(...retentionFailures(a, 'runtime'));
  return { ok: out.length === 0, failures: out };
}

export function judgeVaultAuditRetention(auditRetention: unknown): AuditHealthVerdict {
  const r = obj(auditRetention);
  if (!r) return { ok: false, failures: ['vault: /health carries no auditRetention'] };
  const out = retentionFailures(r, 'vault');
  return { ok: out.length === 0, failures: out };
}
