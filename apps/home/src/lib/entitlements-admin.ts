// Cross-principal ENTITLEMENTS — client side (spec 277). Custody ≠ access: an ORG grants a MEMBER (a different SA)
// scoped read access to the org's vault via an entitlement, enforced by the vault.
//
// THROUGH THE ORGANIZATION'S OWN AGENT (spec 448 §0). issue/list/revoke/group are posted to the organization's
// InteractionsDO (`steward.entitlement.*`) with the person's Home session and the organization's oversight wire to them;
// the object verifies both and administers under the grant IT holds (the vault judges `vault:entitlements.admin`). The
// member-read demo reads AS the member through the member's own agent (`steward.entitled.get`), presenting a fresh
// member→person oversight wire the person signs as the member's custodian. No wire is presented to the vault as a
// credential (audit CR-3) and the Home never drives `/mcp/*` (ADR-0044).

import type { Address } from '@agenticprimitives/types';
import { issueSiteDelegation, toWire, type DelegationWire } from './delegation';
import { signHashFor, type Via } from '../home/onboarding';
import { ensureCsrfToken, csrfHeaders } from '../csrf';
import { SESSION_KEY } from '../context/session';
import { readSsoCookie } from './sso-cookie';
import { isScopeDenied, recoverScope } from './scope-recovery';

const A2A = '/a2a';

export interface IssuedEntitlement {
  id: string;
  member: Address;
  resource: string;
  recordType: string;
  validUntil: string | null;
  status: 'granted' | 'revoked' | string;
  createdAt: string;
}

function homeBearer(): string {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    const t = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
    if (t) return t;
  } catch { /* no local session — the parent-domain cookie below */ }
  return readSsoCookie()?.token ?? '';
}

/** One op on an agent's own object. Answers the object's JSON; a transport failure is an `error`. */
async function agentOp(agent: Address, op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureCsrfToken();
  const session = homeBearer();
  if (!session) return { ok: false, error: 'no home session' };
  const r = await fetch(`${A2A}/interactions/${agent.toLowerCase()}/${op}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify({ session, ...body }),
  });
  return (await r.json().catch(() => ({}))) as Record<string, unknown>;
}

/** The organization's own object, presented the organization's oversight wire to the person. A refusal for want of a
 *  record scope the organization's grant predates waits for the re-issue offer and is tried once more when it was
 *  re-issued (`scope-recovery.ts`). */
const orgOp = async (auth: OrgAuthority, action: 'issue' | 'revoke' | 'list' | 'group', args: Record<string, unknown>) => {
  const org = auth.stewardship.delegator as Address;
  const once = () => agentOp(org, `steward.entitlement.${action}`, { stewardship: auth.stewardship, args });
  const j = await once();
  if (j.ok !== true && isScopeDenied([j.error, j.detail].filter(Boolean).join(' ')) && (await recoverScope(org))) return once();
  return j;
};

/** The org's authority for issuer ops — its oversight (stewardship) wire to the person (delegator = org, delegate = the
 *  person). It is shown to the organization's own object as evidence of who is asking; `requester` is that person SA. */
export interface OrgAuthority {
  stewardship: DelegationWire;
  requester: Address;
}

/** The per-alliance membership GROUP id. Being in this group is the collective-capability primitive:
 *  a group-conferred grant an alliance's members issue applies to every SA in the roster (O(members)
 *  instead of O(members²) direct grants). Domain-agnostic — a relying app maps its own meaning onto it. */
export function allianceGroupId(allianceSA: Address): string {
  return `urn:alliance:${allianceSA.toLowerCase()}`;
}

/** Add a member org SA to an alliance's membership group. The ALLIANCE owns the group — present its
 *  stewardship authority (delegator = the alliance). Mirrors issueOrgEntitlement's transport. */
export async function addToAllianceGroup(
  auth: OrgAuthority,
  allianceSA: Address,
  member: Address,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const j = await orgOp(auth, 'group', { groupId: allianceGroupId(allianceSA), members: [member], op: 'add' });
  if (j.ok === true) return { ok: true };
  return { ok: false, error: [j.error, j.detail].filter(Boolean).join(' — ') || 'group add failed' };
}

export async function issueOrgEntitlement(
  auth: OrgAuthority,
  grant: { member: Address; recordType: string; fields?: string[]; ttlSeconds?: number; purpose?: string },
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const j = await orgOp(auth, 'issue', {
    subject: grant.member,
    recordType: grant.recordType,
    ...(grant.fields && grant.fields.length ? { fields: grant.fields } : {}),
    ...(typeof grant.ttlSeconds === 'number' ? { ttlSeconds: grant.ttlSeconds } : {}),
    ...(grant.purpose ? { purpose: grant.purpose } : {}),
  });
  if (j.ok === true && typeof j.id === 'string') return { ok: true, id: j.id };
  return { ok: false, error: [j.error, j.detail].filter(Boolean).join(' — ') || 'issue failed' };
}

export async function listOrgEntitlements(auth: OrgAuthority): Promise<IssuedEntitlement[]> {
  const j = await orgOp(auth, 'list', {});
  return Array.isArray(j.entitlements) ? (j.entitlements as IssuedEntitlement[]) : [];
}

export async function revokeOrgEntitlement(
  auth: OrgAuthority,
  id: string,
): Promise<{ ok: true; revoked: boolean } | { ok: false; error: string }> {
  const j = await orgOp(auth, 'revoke', { id });
  if (j.ok === true) return { ok: true, revoked: j.revoked === true };
  return { ok: false, error: [j.error, j.detail].filter(Boolean).join(' — ') || 'revoke failed' };
}

/** Read an ORG's vault record AS a member, gated by the entitlement. Only works when the connected person CUSTODIES
 *  `member` (so they can sign the member's oversight wire to themselves) — the demonstrable case where the member is one
 *  of the person's own agents. The read runs through the MEMBER's own agent, under its own grant, so a record type that
 *  grant does not name is refused `record_scope_denied`. Returns the data, or a denial reason. */
export async function readOrgAsMember(opts: {
  member: Address;
  person: Address;
  via: Via;
  token?: string | null;
  owner: Address;
  recordType: string;
  fields?: string[];
}): Promise<{ ok: true; data: unknown; allowedFields: string[] | null } | { ok: false; error: string; reason?: string }> {
  // A fresh, short-lived member→person oversight wire, signed by the person as the member's custodian (signHashFor
  // routes to passkey / wallet / KMS by `via`; KMS needs the session token). The member's object verifies it on chain.
  let wire: DelegationWire;
  try {
    const signHash = await signHashFor(opts.via, opts.member, opts.token ? { token: opts.token } : undefined);
    wire = toWire(await issueSiteDelegation(opts.member, opts.person, signHash, 60 * 30));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'could not sign as the member (do you custody it?)' };
  }
  const j = await agentOp(opts.member, 'steward.entitled.get', {
    stewardship: wire,
    args: { owner: opts.owner, recordType: opts.recordType, ...(opts.fields && opts.fields.length ? { fields: opts.fields } : {}) },
  });
  if (j.ok === true) return { ok: true, data: j.data ?? null, allowedFields: (j.allowedFields as string[] | null) ?? null };
  return {
    ok: false,
    error: [j.error, j.detail].filter(Boolean).join(' — ') || 'read failed',
    reason: typeof j.reason === 'string' ? j.reason : undefined,
  };
}
