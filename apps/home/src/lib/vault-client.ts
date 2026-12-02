// An organization's (or a held agent's) vault records, read and written THROUGH ITS OWN AGENT (spec 448 §0).
//
// The Home posts to the agent's InteractionsDO (`/a2a/interactions/<agent>/steward.record.*`) with the person's Home
// session and the wire that says who they are to that agent:
//   · the agent's oversight (stewardship) wire to the person — a steward reads and writes the steward-managed records;
//   · a member-access wire — a member reads the one record it names;
//   · none, when the person IS the agent (their own vault).
// The agent verifies the session and the wire (shape, signature, unrevoked on chain) and reaches the vault under the
// grant IT holds. The wire is evidence of who is asking; it is never presented to the vault as a credential
// (audit CR-3 / spec 448 rule 2), and the Home never drives `/mcp/*` (ADR-0044).
import type { DelegationWire } from './delegation';
import { ensureCsrfToken, csrfHeaders } from '../csrf';
import { SESSION_KEY } from '../context/session';
import { readSsoCookie } from './sso-cookie';
import { withScopeRecovery } from './scope-recovery';

function homeBearer(): string {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    const t = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
    if (t) return t;
  } catch { /* no local session — the parent-domain cookie below */ }
  return readSsoCookie()?.token ?? '';
}

/** The body the agent's object reads to decide who is asking (see the header). Exported for tests. */
export function stewardBody(d: DelegationWire, extra: Record<string, unknown>, session: string): Record<string, unknown> {
  const self = d.delegator.toLowerCase() === d.delegate.toLowerCase();
  return { session, ...(self ? {} : { stewardship: d, scopedAccess: d }), ...extra };
}

/** One op on the agent's own object. A refusal for want of a record scope its grant predates waits for the steward's
 *  answer to the re-issue offer and is tried once more when the grant was re-issued (`scope-recovery.ts`). */
function agentOp(
  d: DelegationWire,
  op: 'steward.record.get' | 'steward.record.put' | 'steward.record.list',
  extra: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withScopeRecovery(d.delegator, () => agentOpOnce(d, op, extra));
}

async function agentOpOnce(
  d: DelegationWire,
  op: 'steward.record.get' | 'steward.record.put' | 'steward.record.list',
  extra: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  await ensureCsrfToken();
  const session = homeBearer();
  if (!session) throw new Error('no home session');
  const agent = d.delegator.toLowerCase();
  const r = await fetch(`/a2a/interactions/${agent}/${op}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify(stewardBody(d, extra, session)),
  });
  const j = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  if (!r.ok || !j || j.ok !== true) {
    throw new Error((j?.detail as string) ?? (j?.error as string) ?? `${op} failed (HTTP ${r.status})`);
  }
  return j;
}

export interface VaultRecordRef {
  record_type: string;
  updated_at: string;
}

/** Enumerate the live record types in the agent's vault (no payloads) — the records its own grant reaches. */
export async function vaultListWithDelegation(d: DelegationWire): Promise<VaultRecordRef[]> {
  const j = await agentOp(d, 'steward.record.list', {});
  return (j.records ?? []) as VaultRecordRef[];
}

/** Read one record from the agent's vault; `null` if absent or tombstoned. */
export async function vaultReadWithDelegation<T = unknown>(
  d: DelegationWire,
  recordType: string,
): Promise<T | null> {
  const j = await agentOp(d, 'steward.record.get', { recordType });
  return (j.data ?? null) as T | null;
}

/** Upsert a steward-managed record in the agent's vault. `data === null` soft-deletes (tombstone). The agent's object
 *  refuses a record outside the steward-managed families (`stewardWritableRecord`). */
export async function vaultWriteWithDelegation(
  d: DelegationWire,
  recordType: string,
  data: unknown,
): Promise<void> {
  await agentOp(d, 'steward.record.put', { recordType, data });
}
