// The judge for AIMS M16 (posture on every audit event), over the vault's public `/health.auditPosture` summary — counts
// and posture KEY NAMES over its newest audit rows, never a value (apps/vault/src/audit-posture.ts `postureHealth`).
export interface PostureVerdict { ok: boolean; failures: string[] }

export function judgeVaultPosture(p: unknown): PostureVerdict {
  const f: string[] = [];
  if (!p || typeof p !== 'object') return { ok: false, failures: ['/health carries no auditPosture (the vault predates M16)'] };
  const x = p as { rows?: number; withPosture?: number; withObservations?: number; keys?: unknown; error?: string };
  if (x.error) f.push(`summary error: ${x.error}`);
  const rows = Number(x.rows ?? 0);
  if (rows === 0) f.push('no audit rows to judge');
  if (Number(x.withPosture ?? -1) !== rows) f.push(`${rows - Number(x.withPosture ?? 0)} of the newest ${rows} rows carry no posture`);
  if (!(Number(x.withObservations ?? 0) > 0)) f.push('no row rests on a chain observation');
  const keys = Array.isArray(x.keys) ? (x.keys as string[]) : [];
  for (const k of ['basis', 'observations', 'o*.kind', 'o*.block']) if (!keys.includes(k)) f.push(`posture key ${k} never appears`);
  return { ok: f.length === 0, failures: f };
}
