# Recovering membership grants on a new Home

HOME-PORT-1 applies specs 321, 323, 382 and 448 to the steward's
`/connect/received-delegations` read. The organization's existing private
`org.membership:member:<agent>` records contain the grant supplied during
admission. Use these records to rebuild a response when changing Homes.

1. Verify the Home session and the organization's current stewardship
   delegation. Supply both to that organization's existing `steward.record.list`
   and `steward.record.getMany` operations. Only read membership keys.
2. Match the key, member, organization and direction of the wire. Verify the
   delegation before returning it. Exclude ended, malformed and unverifiable
   records. A vault record supersedes its cache row even after a departure.
3. Return only the member fields needed by the existing steward view. Keep
   the response private and uncached. Never put a bearer grant in a shared
   directory, a new KV record or an error message.
4. Keep legacy cache-only rows separate. A failed configured vault read must
   never revive an older grant. For cache-only grants including broker grants,
   recheck both endpoints and liveness before returning the existing wire.
   Without a configured runtime, preserve display rows only. Report incomplete
   recovery explicitly.

Verify cold-cache recovery with synthetic records and no real service calls.
Exercise revoked stewardship, mismatched or revoked member wires, ended
memberships, failed reads, batching and separation across organizations.
Existing membership records are required for recovery. This work cannot
reconstruct a grant that was never recorded. Broker grant recovery and
operator backfill remain separate.

The issuance and recovery caveat builder belongs to the same spec 450
`org-resource-access-grant` lifetime class as the enrollment signer. Test both
with the existing 365-day ceiling. This change grants no additional lifetime.

## Rebuilding the person's app list on a second Home

For HOME-PORT-1, the existing app or original Home may still have a signed
person-to-app wire. An owner with a current custody-grade Home session on
the destination estate can present one existing wire at a time. Use
`POST /connect/app-grants` with `{clientId, restore:{template,ref,delegation}}`
over a private connection. The four fields come from the original Home's
authenticated GET or the app holding the grant. Never log or put a grant
in a URL. Switching Homes does not require giving the destination any
source Home credentials or sharing KV between them.

* Check the destination estate and the original digest, person, root,
  configured delegate, exact site-login or ask-as-me scope, expiry,
  signature and revocation. The signature names the delegate address.
  Refuse attribution to any individual app sharing a site key. For a
  shared site key, allow only the neutral identifier derived from the
  verified digest and display the delegate address. Refuse ambiguous
  assistant delegates, missing registrations, unresolved chain reads and
  any mixed restore and edit request.
* Rebuild only the revocable pointer in the existing app list. Never import
  remembered consent, origins, silent renewal, vault grants, act sets or
  history. Keep the original digest and check it again on reads. A failed
  check must be visible as incomplete without exposing that wire. Never
  overwrite a destination row or evict a grant to make room. Require the
  consent sheet to issue authority at the new Home.
* Recovery is owner-assisted. It cannot reconstruct a missing wire, prove
  the history of a shared delegate, or recover an organization-to-broker
  grant. Preserve source data until all outstanding grants are reconciled.
* Use an atomic compare-and-set on the destination list, including an absent
  key. Every writer on a Home that allows imports must compare the exact
  bytes it read. This includes ordinary edits, revocation cleanup, rotation,
  sign-in, demo grants and remembered sign-in timestamps. Return a conflict
  for a stale edit or grant. A stale activity timestamp may be discarded.
  Do not replay a chain transaction on a list conflict. Reload the list
  before reconciling. A new grant must not evict a restored permission.
  Legacy storage without atomic updates retains the existing editing path
  and refuses imports. Never retry a failed atomic write as a plain write.

## Owner controls in Connected

An owner selects one supported site or assistant permission on the original
Home. An assistant permission beside a login can travel on its own. Describe
exactly what is being transferred. Exclude vault access, act sets, prior
versions, remembered consent and session tokens from the transfer.

Before downloading, show a read-only inventory from the authenticated app
list. Count distinct exportable digests separately from excluded records.
List the primary permission and any companion ask, vault permission,
individual acts and older versions independently. Flag missing material,
unverified scope or binding, expiry and unsupported kinds. Where a recorded
permission is missing, do not infer a grant from consent. Review older
permissions at the original Home. Request fresh consent at the destination
only for access the owner still wants. Keep shared sites anonymous.

Two files for one registered client are alternatives. The destination can
accept at most one for that client and may already have an entry. State this
before export. Never represent an available download as a verified restore
or as proof of current on-chain authority. Report incomplete reads separately
without guessing how many grants were withheld. Allow a fresh read and
discard a stale inventory if that read fails.

The inventory belongs only in the owner's current view. Use registered
labels or neutral entry numbers. Do not copy the source list, app-provided
text, signed data, identifiers or consent details into an exclusion report.
Only the selected signed permission may go in the encrypted download.
Reviewing must never edit a permission or prompt for a
signature. Test mixed, duplicate, incomplete and empty lists with fixtures.

Use the pinned JOSE library to encrypt one file in the browser with a fresh
random key for each download. Keep the code separate from the file. Never
place either in a URL, browser storage, clipboard automation or logs. The
owner chooses the file and enters its code in the destination Home. Check
account, network and app binding locally, then show a review before sending
the selected grant to the authenticated, same-origin restore endpoint.
Keep the code and the encrypted file local. The server verifies the signed
grant again. No import can sign the owner in or approve a new request.

1. Open **Connected → Transfer an app permission** at the original Home.
   Review transferable permissions and download one encrypted file.
2. At the new Home sign into the same account and open the same control.
   Choose the file, enter its transfer code and review the permission.
3. Confirm **Restore permission**. Check **Apps you signed into** for sites
   and **Assistants** for assistant permissions. Keep the original Home
   until everything is reconciled. Delete the file and clear the code.

## Isolated verification

Exercise two Homes with separate signing keys, sessions and empty destination
storage on one local chain. Recover a private membership and a relying-app
grant, then check a second local estate with the same account address. That
estate must refuse the first estate's signed delegation and require its own
authorization. Scope this THESIS-9 check to independent trust decisions.
Foreign membership admission from projected roots and delivery of a receipt
to a different estate's vault require separate integration evidence.

Set `HOME_PORTABILITY_FORGE_OUT` to the absolute path of the current
Generation 5 Forge output directory. For a browser rehearsal also set
`HOME_PORTABILITY_BROWSER=1` with Playwright Chromium installed. Run
`pnpm --filter @ap-home/home exec vitest run server/connect/portability-anvil.test.ts`.
The test creates separate local chains and deploys the contracts with fresh
synthetic keys. The private record transport uses fixtures. The third Home,
on the second estate, needs both local stewardship and a local member grant.
Renouncing the first estate's app grant leaves the second estate's grant live.
The optional Chromium step runs the transfer controls in two browser profiles,
downloads an encrypted file and checks that local review precedes the write.
This drill does not contact deployed Homes or production storage.
