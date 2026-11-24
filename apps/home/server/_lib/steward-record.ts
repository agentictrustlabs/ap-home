// WHO MAY HOLD A STEWARDSHIP GRANT ON THEIR LINK (gcid #37, 2026-11-24).
//
// A workspace member's invitation hands them a real `workspace → member` site grant (RecognizedEnroll's
// `workspace-member-invite`, claimed through /connect/workspace-invite). A site grant has exactly the caveat shape a
// stewardship grant has (governance allowedTargets, no record scope): the org-create ceremony mints stewardship with
// the same builder. So `verifyStewardship` cannot tell them apart, and before this a member who copied their site
// grant into their own link's `stewardshipDelegation` (POST /connect/related-orgs lets a person write their own link)
// verified as a steward everywhere: GCID Admin on the operator workspace, invite/remove, co-manager offers, the org
// contact, an app's "acts for".
//
// The wire still decides whether stewardship is LIVE (org-signed, unrevoked). What this adds is who may present one:
//   - a link whose relationship is `member` never carries stewardship;
//   - a person the SERVER has seen become a member of that agent (claiming a workspace invitation, or a member link
//     written or removed through /connect/related-orgs) is marked here, in a key no client writes. The mark outlives
//     the link, so deleting the member link and writing a fresh "steward" one does not wash it off.
//   - only a stewardship ceremony the server itself checks clears the mark: accepting a co-manager offer, which a
//     verified steward made (co-manager.ts).
// Org creators and personas are never marked, so their links pass exactly as before.
import type { KVNamespace } from './server-broker';
import type { IncomingDelegation } from './verify-delegation';
import { verifyStewardship } from './verify-stewardship';

type Kv = Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put' | 'delete'>>;

export const memberMarkKey = (person: string, org: string): string => `member-mark:${person.toLowerCase()}:${org.toLowerCase()}`;

/** Record that the server saw `person` become a member of `org`. Never throws (the caller's own write stands). */
export async function markMember(kv: Kv, person: string, org: string, via: string): Promise<void> {
  try {
    if (!kv.put || (await kv.get(memberMarkKey(person, org)))) return;
    await kv.put(memberMarkKey(person, org), JSON.stringify({ via, at: Date.now() }));
  } catch (e) {
    console.warn('[steward-record] member mark not written', { person, org, via, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Only for a stewardship ceremony the server verified (co-manager acceptance). */
export async function clearMemberMark(kv: Kv, person: string, org: string): Promise<void> {
  await kv.delete?.(memberMarkKey(person, org));
}

export async function isMarkedMember(kv: Kv, person: string, org: string): Promise<boolean> {
  try {
    return !!(await kv.get(memberMarkKey(person, org)));
  } catch {
    return true; // fail closed: an unreadable mark is not a clean record
  }
}

/** A link's own word: `member` never stewards. A link with no word is a legacy creator link (steward). */
export function linkMaySteward(link: { relationship?: unknown } | null | undefined): boolean {
  return !!link && String(link.relationship ?? 'steward').toLowerCase() !== 'member';
}

/** The stewardship grant on `person`'s link to `org`, if that link may carry one. NOT verified on chain: callers that
 *  authorize anything pass it to `verifyStewardship` (or use `verifiedStewardship`). */
export async function stewardWireOf(kv: Kv, person: string, org: string): Promise<IncomingDelegation | undefined> {
  try {
    const raw = await kv.get(`related:${person.toLowerCase()}:${org.toLowerCase()}`);
    const link = raw ? (JSON.parse(raw) as { relationship?: string; stewardshipDelegation?: IncomingDelegation | null }) : null;
    if (!link?.stewardshipDelegation || !linkMaySteward(link)) return undefined;
    if (await isMarkedMember(kv, person, org)) return undefined;
    return link.stewardshipDelegation;
  } catch {
    return undefined;
  }
}

/** `person`'s live stewardship of `org`: a link that may carry it, and a grant that verifies on chain. */
export async function verifiedStewardship(
  env: { RPC_URL?: string; AUTH_CODES: Kv },
  person: string,
  org: string,
): Promise<IncomingDelegation | null> {
  const wire = await stewardWireOf(env.AUTH_CODES, person, org);
  if (!wire) return null;
  return (await verifyStewardship(env, org.toLowerCase(), person.toLowerCase(), wire).catch(() => false)) ? wire : null;
}
