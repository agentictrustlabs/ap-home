// POST /connect/workspace-invite — the P4 membership handoff between two Home ceremonies.
//
// A workspace member's vault access is a `workspace → member` delegation only the CUSTODIAN's
// credential can sign, but only the MEMBER's session may write the member's own related-agent
// link. So the grant travels through a single-use stash:
//
//   invite leg (custodian session):  sign the grant in the `workspace-member-invite` ceremony,
//                                    stash it here keyed (workspace, member).
//   join leg   (member session):     `workspace-join` claims the stash — single use — and writes
//                                    the member's own link via /connect/related-orgs.
//
// The stash carries NO authority of its own: the delegation inside it is custodian-signed and
// verified where it is used (the vault), and the roster in the workspace vault still gates every
// call the relying app makes. Losing this KV loses pending invitations, nothing else.
import { importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, type FnContext } from '../_lib/server-broker';
import { isAllowedClientOrigin } from '../../src/lib/oidc-clients';
import { markMember, memberMarkKey } from '../_lib/steward-record';
import { verifyDelegation } from '../_lib/verify-delegation';

function cors(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  return origin && isAllowedClientOrigin(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', vary: 'Origin' }
    : {};
}

function jsonCors(body: unknown, request: Request, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...cors(request) } });
}

export const onRequestOptions = async ({ request }: FnContext): Promise<Response> =>
  new Response(null, { status: 204, headers: cors(request) });

const ADDRESS = /^0x[0-9a-f]{40}$/;
/** Pending invitations are an offer, not a standing state — a week unclaimed, they expire. */
const INVITE_TTL_SECONDS = 7 * 24 * 3600;
const JOIN_WINDOW_MS = 30 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const missingInvite = 'Home has no pending invitation for this account. If you already joined, return to the app and open your portal. Otherwise ask the steward to invite your personal FaithNet agent name.';

async function sessionPersonOf(request: Request, env: FnContext['env']): Promise<string | null> {
  const auth = request.headers.get('authorization') ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!bearer) return null;
  const homeAud = env.DEMO_SSO_AUD ?? 'demo-sso';
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(bearer, { keys, expectedAud: homeAud, expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (!v.ok) return null;
  return (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase() || null;
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as {
    workspace?: string;
    member?: string;
    /** Custodian leg: the signed `workspace → member` delegation (wire form). */
    delegation?: unknown;
    /** Custodian leg: the record-covering MEMBERSHIP wire (P4) — stashed beside the site grant. */
    membership?: unknown;
    workspaceName?: string;
    /** Custodian leg, GOVERNED workspace (2026-10-02): the organization that governs it, the org→member access
     *  grant and the organization's signed half of the has-member credential — the same artifacts
     *  `/connect/org-invite/agent` just recorded, carried here so the member's join records the membership on
     *  the governor and countersigns. Absent for a legacy workspace. Opaque: verified where they are used. */
    governor?: string;
    governorName?: string;
    governorAccess?: unknown;
    relationshipOffer?: unknown;
    /** Custodian leg, when the invitation is INTO A TEAM and offers a role (spec 427): a team is an organization and
     *  holds its own members, so the invite also invited into the team itself — these are the team→member access
     *  grant and the team's signed half of the has-member credential that `/connect/org-invite/agent` just recorded
     *  (with the role), carried so the member's join records the membership ON THE TEAM. Opaque, like the governor's. */
    teamAccess?: unknown;
    teamRelationshipOffer?: unknown;
    teamRoleName?: string;
    /** Member leg: claim (and consume) the pending invitation addressed to the session's person. */
    claim?: boolean;
    /** A single tab may resume its own claim until it finishes recording membership. */
    attempt?: string;
    /** Receipt issued with that claim. Completing an old claim must never remove a new offer. */
    complete?: string;
  } | null;
  const workspace = (body?.workspace ?? '').toLowerCase();
  if (!ADDRESS.test(workspace)) return jsonCors({ error: 'workspace (0x…40) required' }, request, 400);

  const person = await sessionPersonOf(request, env);
  if (!person) return jsonCors({ error: 'a Home session is required' }, request, 401);
  const key = (member: string) => `wsinvite:${workspace}:${member}`;

  if (body?.claim || body?.complete !== undefined) {
    if (body.member !== undefined && (typeof body.member !== 'string' || body.member.toLowerCase() !== person))
      return jsonCors({ error: 'You connected with a different FaithNet account. Choose the invited account, or ask the steward to invite your personal FaithNet agent name.' }, request, 403);
    if ((body.attempt !== undefined && !UUID.test(body.attempt)) || (body.complete !== undefined && !UUID.test(body.complete)))
      return jsonCors({ error: 'Invalid join attempt.' }, request, 400);
    const kv = env.AUTH_CODES;
    if (!kv.compareAndSet) return jsonCors({ error: 'Invitation storage is unavailable. Try again shortly.' }, request, 503);
    const inviteKey = key(person);
    const raw = await kv.get(inviteKey);
    const { joinClaim, ...invite } = raw ? JSON.parse(raw) : {};
    if (body.complete !== undefined) {
      // An acknowledgement is idempotent. It can only spend the exact reservation it was issued for.
      if (raw && joinClaim?.receipt === body.complete) await kv.compareAndSet(inviteKey, raw, null);
      return jsonCors({ ok: true }, request);
    }
    if (!raw || (joinClaim && joinClaim.until <= Date.now())) return jsonCors({ error: missingInvite }, request, 404);
    if (joinClaim && joinClaim.attempt !== body.attempt)
      return jsonCors({ error: 'This invitation was opened in another tab. Finish joining in that tab, or ask the steward to send a new invitation.' }, request, 409);
    // Mark the person as a member before exposing a stewardship-shaped site grant. A failed marker write
    // leaves the original invitation available; the marker itself never establishes membership or access.
    await markMember(kv, person, workspace, 'workspace-invite:claim');
    if (!await kv.get(memberMarkKey(person, workspace)).catch(() => null))
      return jsonCors({ error: 'Home could not prepare this membership. Retry in this tab.' }, request, 503);
    const claim = joinClaim ?? (body.attempt ? { attempt: body.attempt, receipt: crypto.randomUUID(), until: Date.now() + JOIN_WINDOW_MS } : null);
    // Older clients consume immediately. Current clients reserve the offer until all membership writes succeed.
    // CAS prevents concurrent claims, acknowledgements and replacement invitations from spending one another.
    if (!await kv.compareAndSet(inviteKey, raw, claim ? JSON.stringify({ ...invite, joinClaim: claim }) : null))
      return jsonCors({ error: 'This invitation changed during sign-in. Open the latest invitation and try again.' }, request, 409);
    return jsonCors({ ok: true, invite, ...(claim ? { receipt: claim.receipt } : {}) }, request);
  }

  // CUSTODIAN leg — stash a signed grant for a named member. The signer must actually govern
  // this workspace: their own related-agent link to it, relationship steward.
  const member = (body?.member ?? '').toLowerCase();
  if (!ADDRESS.test(member)) return jsonCors({ error: 'member (0x…40) required' }, request, 400);
  if (!body?.delegation || typeof body.delegation !== 'object') {
    return jsonCors({ error: 'delegation (wire form) required' }, request, 400);
  }
  // Whose invitation this is comes from verified evidence, never from a link the caller wrote about herself (audit CR-4,
  // rule 1): the grant she stashes must be the WORKSPACE's own — delegator the workspace, delegate the member named,
  // signed under the workspace's ERC-1271 (which only its custodian can make) and live. A stranger cannot produce one.
  const d = body.delegation as { delegator?: string; delegate?: string };
  if (String(d.delegator ?? '').toLowerCase() !== workspace || String(d.delegate ?? '').toLowerCase() !== member) {
    return jsonCors({ error: 'the invitation grant must be from this workspace to the member it names' }, request, 403);
  }
  const signed = await verifyDelegation(env, body.delegation as never).catch(() => ({ ok: false as const, reason: 'unverifiable' }));
  if (!signed.ok) return jsonCors({ error: `only this workspace's custodian or steward may invite into it (the grant does not verify: ${signed.reason})` }, request, 403);
  await env.AUTH_CODES.put(
    key(member),
    JSON.stringify({
      workspace,
      member,
      delegation: body.delegation,
      membership: body.membership ?? null,
      workspaceName: body.workspaceName ?? '',
      ...(typeof body.governor === 'string' && ADDRESS.test(body.governor.toLowerCase())
        ? { governor: body.governor.toLowerCase(), governorName: body.governorName ?? '', governorAccess: body.governorAccess ?? null, relationshipOffer: body.relationshipOffer ?? null }
        : {}),
      ...(body.teamAccess && typeof body.teamAccess === 'object'
        ? { teamAccess: body.teamAccess, teamRelationshipOffer: body.teamRelationshipOffer ?? null, ...(typeof body.teamRoleName === 'string' ? { teamRoleName: body.teamRoleName.slice(0, 60) } : {}) }
        : {}),
      invitedBy: person,
      createdAt: Date.now(),
    }),
    { expirationTtl: INVITE_TTL_SECONDS },
  );
  return jsonCors({ ok: true }, request);
};
