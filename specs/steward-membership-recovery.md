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
reconstruct a grant that was never recorded. Relying-app and broker grant
recovery, operator backfill and confirmation on a second Home remain separate.

The issuance and recovery caveat builder belongs to the same spec 450
`org-resource-access-grant` lifetime class as the enrollment signer. Test both
with the existing 365-day ceiling. This change grants no additional lifetime.
