// Spec 400 W2 (B4) — the grants screen's read: every grant an agent issued, for the person's own agent or an
// organization they steward (never anyone else's). It used to go through the Ask (`/harness/ask` with a supplied
// `access.grants.audit` plan), and the Ask door refuses every request on an estate with no harness agent — Global.Church
// runs none by design — so the screen stayed skeletons under "HARNESS_AGENT_SA not configured". Neither the read nor an
// on-chain revocation needs a harness agent: the runtime answers `/grants/audit` and `/grants/wire` directly
// (agent-runtime grants-direct.ts), and the issuer's own account revokes (`revokeGrantedDelegation`).
import type { Address } from '@agenticprimitives/types';
import type { DelegationWire } from '../lib/delegation';
import { ensureCsrfToken, csrfHeaders } from '../csrf';

export interface GrantRow { kind: string; holder: string; holderName?: string; what: string; digest: string; issuedAt?: string; revoked: boolean; source: string }
export interface GrantsAudit { subject: string; subjectName?: string; why: 'self' | 'stewardship'; count: number; total: number; grants: GrantRow[]; note?: string }

const post = async (path: string, body: Record<string, unknown>): Promise<{ status: number; out: Record<string, unknown> }> => {
  await ensureCsrfToken();
  const r = await fetch(path, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', ...csrfHeaders() }, body: JSON.stringify(body) });
  return { status: r.status, out: (await r.json().catch(() => ({}))) as Record<string, unknown> };
};

/** Every grant `subject` (default: the person's own agent) issued. `harness` says whether this estate runs a harness
 *  agent — without one, the Ask's own acts (retiring an account at a company) are not available here; the list is. */
export async function auditGrants(input: { person: Address; session: { token: string }; subject?: string }): Promise<{ ok: true; audit: GrantsAudit; harness: boolean } | { ok: false; error: string }> {
  const { status, out } = await post('/a2a/grants/audit', { session: input.session.token, ...(input.subject ? { subject: input.subject } : {}) });
  if (out.ok === true && out.audit) return { ok: true, audit: out.audit as GrantsAudit, harness: out.harness === true };
  return { ok: false, error: String(out.error ?? out.detail ?? `the grants could not be read (HTTP ${status})`) };
}

/** The wire of one grant `subject` issued, by digest — for its issuer to revoke on chain. */
export async function readGrantWire(input: { session: { token: string }; subject: string; digest: string }): Promise<{ ok: true; wire: DelegationWire } | { ok: false; error: string }> {
  const { status, out } = await post('/a2a/grants/wire', { session: input.session.token, subject: input.subject, digest: input.digest });
  if (out.ok === true && out.wire) return { ok: true, wire: out.wire as DelegationWire };
  return { ok: false, error: String(out.error ?? `the grant could not be read (HTTP ${status})`) };
}
