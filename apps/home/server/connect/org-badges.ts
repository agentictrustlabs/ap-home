// /connect/org-badges — the VERIFIED BADGES of one organization, for the person who stewards it.
//
// A badge is a credential the MyOrgWallet workspace issued into the organization's own vault after its steward approved
// it (src/lib/myorgwallet-record.ts). An app the steward is signed in to may need to say which badges the organization
// holds: Salt Exchange's workspace agent answers that question for its partner organizations. Giving such an app the
// `library` route would hand it the whole library, to read and to write. This route reads one folder and returns only
// what verifies:
//
//   GET ?org=0x…  → { ok, org, badges: [{ hash, type, statement, validFrom, claims }], unverified, other }
//
// WHO MAY ASK: the person's Home session, or the id_token of an app whose curated entry lists `org-badges`.
// WHAT DECIDES: the library's own org scope (`libraryListing`): the person's stewardship or scoped grant, checked again
// by the organization's object. Nothing here grants access; it narrows what an admitted reader is shown.
// A stored badge that does not verify against the issuer's live key is counted in `unverified`, never listed. `other`
// counts the credentials in that folder the MyOrgWallet workspace did not issue.
import { createPublicClient, http, keccak256, toBytes, type Address, type Hex, type PublicClient } from 'viem';
import { verifyWorkspaceCredential, type WorkspaceCredential } from '@ap-home/shared/myorgwallet-issuer';
import { personFromBearer } from '../_lib/person-bearer';
import type { FnContext } from '../_lib/server-broker';
import { CHAIN, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { libraryListing } from './library';

const CREDENTIALS = 'MyOrgWallet/Credentials';
const BINDINGS = 'MyOrgWallet/IssuerBindings';
const ENVELOPE = 'data:application/vc+sd-jwt,';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

interface Row { id: string; name: string; folder: string; accessPolicy?: string; bytesB64?: string }
export interface OrgBadge { hash: Hex; type: string; statement: string; validFrom: string; claims: Record<string, string> }

const decode = (row: Row | undefined): Record<string, unknown> | null => {
  if (!row || row.accessPolicy !== 'private' || !row.bytesB64) return null;
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(row.bytesB64), (c) => c.charCodeAt(0))));
  } catch { return null; }
};

/** The badges in a hydrated `MyOrgWallet` listing that verify for `org`. The same checks the wallet page makes. */
export async function verifiedBadges(rows: readonly Row[], org: Address, client: PublicClient): Promise<{ badges: OrgBadge[]; unverified: number; other: number }> {
  const badges: OrgBadge[] = [];
  let unverified = 0, other = 0;
  for (const row of rows) {
    if (row.folder !== CREDENTIALS || !/^[0-9a-f]{64}$/.test(row.id) || row.name !== `0x${row.id}.json`) continue;
    const hash = `0x${row.id}` as Hex;
    const stored = decode(row);
    const receipt = decode(rows.find((r) => r.folder === BINDINGS && r.name === `${hash}.json`
      && r.id === keccak256(toBytes('myorgwallet/delivery/' + hash)).slice(2)));
    // A credential the organization or a person issued itself is not a badge; it is counted, never described.
    if (stored?.type !== 'EnvelopedVerifiableCredential') { other++; continue; }
    if (typeof stored.id !== 'string' || !stored.id.startsWith(ENVELOPE) || !receipt) { unverified++; continue; }
    try {
      const draft = await verifyWorkspaceCredential({
        binding: receipt.binding, delivery: receipt.delivery, salt: receipt.salt, sdJwt: stored.id.slice(ENVELOPE.length),
      } as WorkspaceCredential, org, hash, client);
      badges.push({ hash, type: draft.type, statement: draft.statement, validFrom: draft.validFrom, claims: draft.claims ?? {} });
    } catch { unverified++; }
  }
  return { badges, unverified, other };
}

/** /connect/person-badges: the signed-in person's OWN verified badges, from their own vault. The same folder and the
 *  same checks as an organization's; an app listed for `person-badges` may ask with the person's sign-in for it. */
export async function personBadges({ request, env }: FnContext): Promise<Response> {
  const who = await personFromBearer(request, env, { apps: 'listed', route: 'person-badges' });
  if (!who) return json({ ok: false, error: 'Sign in to read your badges.' }, 401);
  const url = new URL('/connect/library', request.url);
  url.searchParams.set('folder', 'MyOrgWallet');
  const listing = await libraryListing({ request: new Request(url, { headers: { authorization: `Bearer ${who.token}` } }), env }, who.person);
  const body = (await listing.json().catch(() => null)) as { owner?: string; ownerKind?: string; artifacts?: Row[]; error?: string } | null;
  if (!listing.ok) return json({ ok: false, error: body?.error ?? 'Home could not read your vault.' }, listing.status);
  if (!body || body.ownerKind === 'org' || (body.owner && body.owner.toLowerCase() !== who.person.toLowerCase()) || !Array.isArray(body.artifacts))
    return json({ ok: false, error: 'Home could not read your vault.' }, 502);
  const client = createPublicClient({ chain: CHAIN, transport: http((env as { RPC_URL?: string }).RPC_URL || DEFAULT_RPC_URL) }) as PublicClient;
  return json({ ok: true, person: who.person, ...(await verifiedBadges(body.artifacts, who.person as Address, client)) });
}

export async function orgBadges({ request, env }: FnContext): Promise<Response> {
  const who = await personFromBearer(request, env, { apps: 'listed', route: 'org-badges' });
  if (!who) return json({ ok: false, error: 'Sign in to read an organization’s badges.' }, 401);
  const org = (new URL(request.url).searchParams.get('org') ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(org) || org === who.person) return json({ ok: false, error: 'Name the organization.' }, 400);

  const url = new URL('/connect/library', request.url);
  url.searchParams.set('org', org);
  url.searchParams.set('folder', 'MyOrgWallet');
  const listing = await libraryListing({ request: new Request(url, { headers: { authorization: `Bearer ${who.token}` } }), env }, who.person);
  const body = (await listing.json().catch(() => null)) as { owner?: string; ownerKind?: string; artifacts?: Row[]; error?: string } | null;
  if (!listing.ok) return json({ ok: false, error: body?.error ?? 'Home could not read the organization’s vault.' }, listing.status);
  if (!body || body.ownerKind !== 'org' || body.owner?.toLowerCase() !== org || !Array.isArray(body.artifacts))
    return json({ ok: false, error: 'Home could not verify access to the organization’s vault.' }, 502);

  const client = createPublicClient({ chain: CHAIN, transport: http((env as { RPC_URL?: string }).RPC_URL || DEFAULT_RPC_URL) }) as PublicClient;
  return json({ ok: true, org, ...(await verifiedBadges(body.artifacts, org as Address, client)) });
}
