// /connect/household-stewards — a household's stewards and members as Home knows them, and the steward invitation
// (src/lib/household-steward-invitation.ts says what it is and why).
//
//   GET  ?org=<household>                         a steward or member: the roster (each steward's household grant
//                                                 re-verified on chain on this read) + the steward invitations;
//                                                 an invitee with a pending invitation: their own invitation only.
//   POST { action: 'invite', org, invitee, label?, delegation }   a steward, from Home's approval page
//   POST { action: 'accept', org }                                the invitee, from their own Home
//   POST { action: 'cancel', org, invitee }                       a steward; a pending invitation only
//   POST { action: 'end', org, steward }                          a steward, AFTER the grant was revoked on chain
//   GET  ?mine=1                                  the caller's own pending invitations, across every agent (Home only)
//   GET  ?org=<agent>&wireOf=<steward>            a steward: that steward's grant, to revoke it on chain (Home only)
//
// The route says "household" because it was built for one; it serves every organization, team and service alike.
//
// READ with a Home session OR a registered app's id_token (an app reads who may decide). WRITE with a Home session
// only: an app can neither invite nor accept — those are the two people's own acts at their own Homes.
//
// A steward who reads the roster and is not on it yet is recorded on it (their grant verified first): that is how the
// household's founder — whose grant lives only on their own link — appears to the second steward.
import type { FnContext } from '../_lib/server-broker';
import { personFromBearer } from '../_lib/person-bearer';
import { verifyStewardship } from '../_lib/verify-stewardship';
import { verifyDelegation, type IncomingDelegation } from '../_lib/verify-delegation';
import { mergeRelationshipEntry, readRelationshipsDoc } from '../lib/relationships-doc';
import { clearMemberMark, isMarkedMember, linkMaySteward } from '../_lib/steward-record';
import {
  KEYS, StewardInvitationError, accept, assembleRoster, cancel, end, householdNameOf, invite, isAgent, viewOf, withSteward,
  type StewardEntry, type StewardInvitation, type Verify,
} from '../../src/lib/household-steward-invitation';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors } });
const refusal = (code: string, error: string, status: number) => json({ ok: false, code, error }, status);

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

type Env = FnContext['env'];
/** Seams for tests. Production passes none. */
export interface Deps { verify?: Verify; verifyMember?: (grant: IncomingDelegation) => Promise<boolean>; now?: () => number; merge?: typeof mergeRelationshipEntry; readDoc?: typeof readRelationshipsDoc }

/**
 * WHAT THE PERSON'S OWN RECORD SAYS AFTER THE ACCEPT. The household's agent decides standing from the person's own
 * `relationships.data` and verifies the FIRST wire on their link to the household (`relationshipRows`). Home's KV link
 * is only a projection, so "accepted" is said only when that record was read back carrying the household's grant first:
 *   recorded      — the link says steward and its first wire is this grant (the agent will see a steward);
 *   not-recorded  — the record was read and does not (the merge did not land, or an older runtime appended the grant);
 *   unreadable    — the record could not be read (the person's storage is not on, or the session leaf has lapsed).
 */
export type VaultStanding = 'recorded' | 'not-recorded' | 'unreadable';
export function vaultStandingOf(doc: { orgs?: Record<string, { relationship?: string; delegations?: unknown[] }> } | null, org: string, grant: { signature?: string }): VaultStanding {
  if (!doc) return 'unreadable';
  const row = Object.entries(doc.orgs ?? {}).find(([k]) => k.toLowerCase() === org)?.[1];
  const first = Array.isArray(row?.delegations) ? (row!.delegations[0] as { signature?: string } | undefined) : undefined;
  return row?.relationship === 'steward' && !!first?.signature && first.signature.toLowerCase() === String(grant.signature ?? '').toLowerCase() ? 'recorded' : 'not-recorded';
}
/** A link's household name, unless it is only the household's address. */
const realName = (s: unknown): string | undefined => (typeof s === 'string' && s.trim() && !isAgent(s.trim()) ? s.trim() : undefined);

const getJson = async <T,>(env: Env, key: string, dflt: T): Promise<T> => {
  const raw = await env.AUTH_CODES.get(key);
  if (!raw) return dflt;
  try { return JSON.parse(raw) as T; } catch { return dflt; }
};
const verifierOf = (env: Env, deps: Deps): Verify => deps.verify ?? ((org, person, wire) => verifyStewardship(env, org, person, wire as IncomingDelegation));

/** The caller's own standing, from their link: a household grant that verifies is a steward; a member link, or a row
 *  in the household's member index, is a member. */
async function standingOf(env: Env, person: string, org: string, verify: Verify, verifyMember?: (grant: IncomingDelegation) => Promise<boolean>): Promise<{ you: 'steward' | 'member' | null; wire: unknown }> {
  const link = await getJson<{ relationship?: string; stewardshipDelegation?: unknown; memberAccessDelegation?: IncomingDelegation | null; status?: string } | null>(env, `related:${person}:${org}`, null);
  // WHO MAY PRESENT ONE (steward-record.ts): a `member` link, or a person the server saw join as a member, never carries
  // stewardship — a member's site grant has the same shape. Accepting an invitation below is what clears that mark.
  if (link?.stewardshipDelegation && linkMaySteward(link) && !(await isMarkedMember(env.AUTH_CODES, person, org))
      && (await verify(org, person, link.stewardshipDelegation).catch(() => false))) return { you: 'steward', wire: link.stewardshipDelegation };
  // MEMBERSHIP IS THE HOUSEHOLD'S GRANT, NOT THE PERSON'S OWN NOTE (spec 445 RUNC-2). A person can write their own
  // `related:` link (relationship 'member') and can append themselves to `delegated-idx:<org>` with a delegation THEY
  // signed — so neither proves the household admitted them, and either would let anyone read any household's roster.
  // A member is someone holding a member-access grant the HOUSEHOLD signed to them (ERC-1271 by the household, in its
  // time window), exactly as the steward above holds the household's stewardship grant.
  const mad = link?.memberAccessDelegation;
  if (mad && (!link?.status || link.status === 'active')
      && String(mad.delegator ?? '').toLowerCase() === org && String(mad.delegate ?? '').toLowerCase() === person
      && (await (verifyMember ?? ((g: IncomingDelegation) => verifyMemberGrant(env, g)))(mad).catch(() => false))) return { you: 'member', wire: null };
  return { you: null, wire: null };
}
async function verifyMemberGrant(env: Env, grant: IncomingDelegation): Promise<boolean> {
  try { return (await verifyDelegation(env as { RPC_URL?: string }, grant)).ok; } catch { return false; }
}
async function invitationsOf(env: Env, org: string): Promise<StewardInvitation[]> {
  const idx = await getJson<string[]>(env, KEYS.invites(org), []);
  const rows = await Promise.all(idx.map((invitee) => getJson<StewardInvitation | null>(env, KEYS.invite(org, invitee), null)));
  return rows.filter((r): r is StewardInvitation => !!r);
}
async function putInvitation(env: Env, inv: StewardInvitation): Promise<void> {
  await env.AUTH_CODES.put(KEYS.invite(inv.org, inv.invitee), JSON.stringify(inv));
  const idx = await getJson<string[]>(env, KEYS.invites(inv.org), []);
  if (!idx.includes(inv.invitee)) await env.AUTH_CODES.put(KEYS.invites(inv.org), JSON.stringify([...idx, inv.invitee]));
  const mine = await getJson<string[]>(env, KEYS.mine(inv.invitee), []);
  if (!mine.includes(inv.org)) await env.AUTH_CODES.put(KEYS.mine(inv.invitee), JSON.stringify([...mine, inv.org]));
}
/** The grant Home holds for a steward of `org`: the roster's, else their own link's. */
async function heldWireOf(env: Env, org: string, steward: string): Promise<unknown> {
  const onRoster = (await getJson<StewardEntry[]>(env, KEYS.roster(org), [])).find((s) => s.agent === steward);
  if (onRoster) return onRoster.delegation;
  return (await getJson<{ stewardshipDelegation?: unknown } | null>(env, `related:${steward}:${org}`, null))?.stewardshipDelegation ?? null;
}
async function addToRoster(env: Env, org: string, entry: StewardEntry): Promise<void> {
  const list = await getJson<StewardEntry[]>(env, KEYS.roster(org), []);
  const next = withSteward(list, entry);
  if (next !== list) await env.AUTH_CODES.put(KEYS.roster(org), JSON.stringify(next));
}

export async function handleGet({ request, env }: FnContext, deps: Deps = {}): Promise<Response> {
  const who = await personFromBearer(request, env, { apps: 'listed', route: 'household-stewards' });
  if (!who) return refusal('sign_in_required', 'Sign in with Home first.', 401);
  const q = new URL(request.url).searchParams;
  if (q.get('mine')) {
    // The caller's own pending invitations, wherever they are. Their own Home only: an app learns nothing here.
    if (who.via !== 'session') return refusal('session_required', 'Your steward invitations are read in your own Home session.', 403);
    const orgs = await getJson<string[]>(env, KEYS.mine(who.person), []);
    const rows = await Promise.all(orgs.map((o) => getJson<StewardInvitation | null>(env, KEYS.invite(o, who.person), null)));
    return json({ ok: true, invitations: rows.filter((r): r is StewardInvitation => !!r && r.state === 'pending').map(viewOf) });
  }
  const org = (q.get('org') ?? '').toLowerCase();
  if (!isAgent(org)) return refusal('invalid_request', 'org (the household agent address) is required.', 400);
  const verify = verifierOf(env, deps);
  const now = deps.now?.() ?? Date.now();
  const mine = await standingOf(env, who.person, org, verify, deps.verifyMember);
  const wireOf = (q.get('wireOf') ?? '').toLowerCase();
  if (wireOf) {
    // A grant is handed only to a steward, in Home, to revoke it on chain. Only its delegate could ever use it.
    if (who.via !== 'session') return refusal('session_required', 'A steward’s grant is read in your own Home session.', 403);
    if (mine.you !== 'steward') return refusal('not_a_steward', 'Only a steward can read another steward’s grant.', 403);
    const held = isAgent(wireOf) ? await heldWireOf(env, org, wireOf) : null;
    if (!held) return refusal('not_a_steward', 'Home does not list them as a steward.', 404);
    return json({ ok: true, delegation: held });
  }
  if (!mine.you) {
    const own = await getJson<StewardInvitation | null>(env, KEYS.invite(org, who.person), null);
    if (own && own.state === 'pending') return json({ ok: true, org, you: 'invited', people: [], lapsed: [], invitations: [viewOf(own)] });
    return refusal('not_in_household', 'Home does not list you as a steward or member of that household.', 403);
  }
  if (mine.you === 'steward') await addToRoster(env, org, { agent: who.person, delegation: mine.wire as StewardEntry['delegation'], since: now, via: 'founder' });
  const stewards = await getJson<StewardEntry[]>(env, KEYS.roster(org), []);
  const members = (await getJson<Array<{ orgAgent?: string }>>(env, `delegated-idx:${org}`, [])).map((m) => String(m.orgAgent ?? ''));
  if (mine.you === 'member' && !members.some((m) => m.toLowerCase() === who.person)) members.push(who.person);
  const roster = await assembleRoster({ org, you: mine.you, stewards, members, invitations: await invitationsOf(env, org), verify });
  return json({ ok: true, ...roster });
}

export async function handlePost({ request, env }: FnContext, deps: Deps = {}): Promise<Response> {
  const who = await personFromBearer(request, env, { apps: 'listed', route: 'household-stewards' });
  if (!who) return refusal('sign_in_required', 'Sign in with Home first.', 401);
  if (who.via !== 'session') return refusal('session_required', 'Steward invitations are approved and accepted at Home, in your own Home session.', 403);
  const body = (await request.json().catch(() => null)) as { action?: string; org?: string; invitee?: string; steward?: string; label?: string; householdName?: string; delegation?: unknown } | null;
  const org = String(body?.org ?? '').toLowerCase();
  if (!isAgent(org)) return refusal('invalid_request', 'org (the household agent address) is required.', 400);
  const verify = verifierOf(env, deps);
  const now = deps.now?.() ?? Date.now();
  try {
    if (body?.action === 'invite') {
      const mine = await standingOf(env, who.person, org, verify, deps.verifyMember);
      const invitee = String(body.invitee ?? '').toLowerCase();
      const roster = await getJson<StewardEntry[]>(env, KEYS.roster(org), []);
      const onRoster = roster.find((s) => s.agent === invitee);
      // a link that may not carry stewardship (a member's, or a marked member's) does not make them "already a steward"
      const rawLink = isAgent(invitee) ? await getJson<{ relationship?: string; stewardshipDelegation?: unknown } | null>(env, `related:${invitee}:${org}`, null) : null;
      const inviteeLink = rawLink && linkMaySteward(rawLink) && !(await isMarkedMember(env.AUTH_CODES, invitee, org)) ? rawLink : null;
      const alreadySteward = (!!onRoster && (await verify(org, invitee, onRoster.delegation).catch(() => false)))
        || (!!inviteeLink?.stewardshipDelegation && (await verify(org, invitee, inviteeLink.stewardshipDelegation).catch(() => false)));
      const existing = isAgent(invitee) ? await getJson<StewardInvitation | null>(env, KEYS.invite(org, invitee), null) : null;
      // what the agent IS and is called, from the inviting steward's own link (the invitee's link takes both)
      const own = await getJson<{ kind?: string; orgName?: string } | null>(env, `related:${who.person}:${org}`, null);
      const inv = await invite({ org, caller: who.person, invitee, label: body.label, householdName: householdNameOf(body.householdName) ?? householdNameOf(own?.orgName), kind: own?.kind, delegation: body.delegation, callerIsSteward: mine.you === 'steward', alreadySteward, existing: existing?.state === 'accepted' && !alreadySteward ? null : existing, now, verify });
      if (mine.you === 'steward') await addToRoster(env, org, { agent: who.person, delegation: mine.wire as StewardEntry['delegation'], since: now, via: 'founder' });
      await putInvitation(env, inv);
      return json({ ok: true, invitation: viewOf(inv) });
    }
    if (body?.action === 'accept') {
      const invitation = await getJson<StewardInvitation | null>(env, KEYS.invite(org, who.person), null);
      const done = await accept({ caller: who.person, invitation, now, verify });
      // THE LINK BECOMES A STEWARD'S. This is the one place a stored `member` is promoted: the household's grant to this
      // person was just verified on chain, which is exactly what stewardship is (the word follows the wire).
      const key = `related:${who.person}:${org}`;
      const existing = await getJson<Record<string, unknown>>(env, key, {});
      const link = {
        ...existing,
        orgAgent: org,
        // the household's name: the link's own, else the name the inviting steward's app showed — never the INVITEE's
        // label (that names the person, and an address is not a name)
        orgName: realName(existing.orgName) ?? done.householdName ?? (existing.orgName as string) ?? org,
        purpose: (existing.purpose as string) ?? 'household-steward-invitation',
        requestedBy: (existing.requestedBy as string) ?? '',
        siteDelegation: existing.siteDelegation ?? null,
        proofHash: existing.proofHash ?? null,
        kind: (existing.kind as string) ?? done.kind ?? 'household',
        parent: (existing.parent as string) ?? who.person,
        relationship: 'steward',
        stewardshipDelegation: done.delegation,
        createdAt: (existing.createdAt as number) ?? now,
      };
      await env.AUTH_CODES.put(key, JSON.stringify(link));
      // A member who becomes a steward: this is the stewardship ceremony the server itself checked (a verified steward
      // invited, the agent's grant to this person verifies), so the member mark no longer hides the grant.
      await clearMemberMark(env.AUTH_CODES, who.person, org);
      const idx = await getJson<string[]>(env, `related-idx:${who.person}`, []);
      if (!idx.some((a) => a.toLowerCase() === org)) await env.AUTH_CODES.put(`related-idx:${who.person}`, JSON.stringify([...idx, org]));
      // the person's authoritative relationships doc (what their agent's standing check reads); best-effort as elsewhere
      const wrote = await (deps.merge ?? mergeRelationshipEntry)(env, who.person, who.token, { org, relationship: 'steward', ...(realName(link.orgName) ? { orgName: String(link.orgName) } : {}), kind: String(link.kind), parent: String(link.parent), delegations: [done.delegation] });
      await addToRoster(env, org, { agent: who.person, delegation: done.delegation, since: now, via: 'invitation' });
      if (done !== invitation) await putInvitation(env, done);
      // READ IT BACK: the merge is best-effort and answers nothing, so the accept says what the person's own record holds
      const vaultStanding = vaultStandingOf(await (deps.readDoc ?? readRelationshipsDoc)(env, who.person, who.token).catch(() => null), org, done.delegation);
      return json({ ok: true, relationship: 'steward', vaultStanding, ...(wrote && wrote.ok === false ? { vaultWrite: { written: false, error: wrote.error } } : {}), invitation: viewOf(done) });
    }
    if (body?.action === 'cancel') {
      const mine = await standingOf(env, who.person, org, verify, deps.verifyMember);
      const invitee = String(body.invitee ?? '').toLowerCase();
      const invitation = isAgent(invitee) ? await getJson<StewardInvitation | null>(env, KEYS.invite(org, invitee), null) : null;
      const out = cancel({ callerIsSteward: mine.you === 'steward', invitation, now });
      if (out !== invitation) await putInvitation(env, out);
      return json({ ok: true, invitation: viewOf(out) });
    }
    if (body?.action === 'end') {
      const mine = await standingOf(env, who.person, org, verify, deps.verifyMember);
      const target = String(body.steward ?? '').toLowerCase();
      const held = isAgent(target) ? await heldWireOf(env, org, target) : null;
      const invitation = isAgent(target) ? await getJson<StewardInvitation | null>(env, KEYS.invite(org, target), null) : null;
      const stillVerifies = !!held && (await verify(org, target, held).catch(() => true)); // an unreadable chain ends nothing
      const out = end({ caller: who.person, target, callerIsSteward: mine.you === 'steward', held: !!held, stillVerifies, invitation, now });
      const roster = await getJson<StewardEntry[]>(env, KEYS.roster(org), []);
      if (roster.some((s) => s.agent === target)) await env.AUTH_CODES.put(KEYS.roster(org), JSON.stringify(roster.filter((s) => s.agent !== target)));
      if (out && out !== invitation) await putInvitation(env, out);
      // THEIR LINK STOPS SAYING STEWARD: Home's link is a projection of the grant, and the grant is gone. A person the
      // agent also admitted as a member stays one; otherwise the agent leaves their list.
      const key = `related:${target}:${org}`;
      const link = await getJson<Record<string, unknown> | null>(env, key, null);
      if (link) {
        if (link.memberAccessDelegation) await env.AUTH_CODES.put(key, JSON.stringify({ ...link, relationship: 'member', stewardshipDelegation: null }));
        else {
          await env.AUTH_CODES.delete(key);
          const idx = await getJson<string[]>(env, `related-idx:${target}`, []);
          if (idx.some((a) => a.toLowerCase() === org)) await env.AUTH_CODES.put(`related-idx:${target}`, JSON.stringify(idx.filter((a) => a.toLowerCase() !== org)));
        }
      }
      return json({ ok: true, ended: target });
    }
    return refusal('invalid_request', 'action must be invite, accept, cancel or end.', 400);
  } catch (e) {
    if (e instanceof StewardInvitationError) return refusal(e.code, e.message, e.status);
    throw e;
  }
}

export const onRequestGet = (c: FnContext) => handleGet(c);
export const onRequestPost = (c: FnContext) => handlePost(c);
