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
  Refuse ambiguous shared delegates, missing registrations, unresolved
  chain reads and any mixed restore and edit request.
* Rebuild only the revocable pointer in the existing app list. Never import
  remembered consent, origins, silent renewal, vault grants, act sets or
  history. Keep the original digest and check it again on reads. A failed
  check must be visible as incomplete without exposing that wire. Never
  overwrite a destination row or evict a grant to make room. Require the
  consent sheet to issue authority at the new Home.
* Recovery is owner-assisted. It cannot reconstruct a missing wire, prove
  the history of a shared delegate, or recover an organization-to-broker
  grant. Preserve source data until all outstanding grants are reconciled.
Perform imports sequentially while the owner is not editing the destination
list. The existing KV list has no transaction across concurrent updates.

## Isolated verification

Exercise two Homes with separate signing keys, sessions and empty destination
storage on one local chain. Recover a private membership and a relying-app
grant, then check a second local estate with the same account address. That
estate must refuse the first estate's signed delegation and require its own
authorization. Scope this THESIS-9 check to independent trust decisions.
Foreign membership admission from projected roots and delivery of a receipt
to a different estate's vault require separate integration evidence.

Set `HOME_PORTABILITY_FORGE_OUT` to the absolute path of the current
Generation 5 Forge output directory and run
`pnpm --filter @ap-home/home exec vitest run server/connect/portability-anvil.test.ts`.
The test creates separate local chains and deploys the contracts with fresh
synthetic keys. The private record transport uses fixtures. The third Home,
on the second estate, needs both local stewardship and a local member grant.
Renouncing the first estate's app grant leaves the second estate's grant live.
This drill does not contact deployed Homes or production storage.
