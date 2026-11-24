// Spec 400 W2 (B4) — THE GRANTS SCREEN WITHOUT A HARNESS AGENT. The screen used to read through the Ask
// (`/harness/ask` with a supplied `access.grants.audit` plan), and the Ask door refuses every request on an estate
// that runs no harness agent (`HARNESS_AGENT_SA` unset — Global.Church's two estates, by design). Nothing in the
// READ needs one: the audit is the subject's own object enumerating what it issued, and the asker's entitlement is
// their own agent or an organization they steward (on-chain standing, `readableVaults`). Nor does a REVOCATION of
// an on-chain grant: the issuer's own account calls `revokeDelegationByOwner`, signed by the custodian credential
// the steward already holds — the same act the app-grants panel performs. Only the Ask's revoke (redeemed through
// the harness's service account) needs a harness agent, so the screen no longer goes through it.
//
// Two reads, both gated on the SAME entitlement the Ask used:
//   · `grantsAuditFor` — every grant the subject issued (the `access.grants.audit` invoker, unchanged);
//   · `grantWireForRevoke` — the wire of ONE of them, by digest, so its issuer can revoke it on chain.
import type { Address } from 'viem';
import { accessAuditInvoker, type HarnessDeps } from './harness-run.js';

type Deps = Pick<HarnessDeps, 'auditGrants' | 'readableVaults' | 'resolveName' | 'nameOf' | 'grantWireByDigest'>;

export interface GrantsAuditV1 {
  subject: string; subjectName?: string; why: 'self' | 'stewardship'; count: number; total: number;
  grants: Array<{ kind: string; holder: string; holderName?: string; what: string; digest: string; issuedAt?: string; revoked: boolean; source: string }>;
  note?: string;
}

export type DirectResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 403 | 404 | 503; error: string };

/** Every grant `subject` (default: the asker's own agent) issued — refused unless it is the asker's own or one they steward. */
export async function grantsAuditFor(deps: Deps, person: Address, subject?: string): Promise<DirectResult<GrantsAuditV1>> {
  if (!deps.auditGrants || !deps.readableVaults) return { ok: false, status: 503, error: 'the grants audit is not wired on this runtime' };
  const out = await accessAuditInvoker(deps as HarnessDeps, person)('access.grants.audit', subject ? { subject } : {}, {} as never) as GrantsAuditV1 & { refused?: string };
  if (out.refused) return { ok: false, status: 403, error: out.refused };
  return { ok: true, value: out };
}

/** The wire of the grant `subject` issued with this `digest`, for its issuer to revoke on chain — only to the asker
 *  whose own agent `subject` is, or who stewards it. Never another issuer's wire. */
export async function grantWireForRevoke(deps: Deps, person: Address, subject: string, digest: string): Promise<DirectResult<{ wire: unknown; hash: string; source: string }>> {
  const want = String(digest ?? '').trim().toLowerCase();
  const who = String(subject ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(want) || !/^0x[0-9a-f]{40}$/.test(who)) return { ok: false, status: 400, error: 'subject (0x… agent) and digest (0x… grant digest) required' };
  if (!deps.readableVaults || !deps.grantWireByDigest) return { ok: false, status: 503, error: 'the grant read is not wired on this runtime' };
  const readable = await deps.readableVaults(person.toLowerCase());
  if (!readable.some((r) => r.subject.toLowerCase() === who)) return { ok: false, status: 403, error: `${subject} is not your own agent or one you steward — its grants are not yours to revoke` };
  const found = await deps.grantWireByDigest(who, want);
  if (!found) return { ok: false, status: 404, error: `no grant with digest ${want.slice(0, 14)}… was issued by ${who} that can be revoked from here` };
  const delegator = String((found.wire as { delegator?: string } | null)?.delegator ?? '').toLowerCase();
  if (delegator !== who) return { ok: false, status: 403, error: 'that grant was issued by someone else — it is not this agent\'s to revoke' };
  return { ok: true, value: found };
}
