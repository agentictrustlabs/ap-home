# Vault access after account recovery

This extends the Home implementation of specs 278 and 448 for D-P0-1, D-P0-2 and D-P1-3.

## Reference: smart-agent patterns to port

Keep the per-owner boundary from the person MCP service. The predecessor has no matching
per-person AKCS recovery path. The Home vault adapter and its existing migrations own this change.

## Recovery and expiry

Before each vault key operation check the current owner's signature and withdrawal state.
A prior successful lookup from another operation cannot authorize access after recovery.
A stored authorization must match the pinned hash. A development binding from a previous
deployment still needs current account authority, review of both managers and local withdrawals.
An unavailable verifier prevents use. The non-authorizing enrollment indicator can continue
to distinguish a transient error from a stale credential. Never regenerate a key on a failed read.

Ordinary reauthorization, including after recovery, preserves the exact owner, vault and
case-sensitive key reference even if the last grant was withdrawn. Enforce this in the write
itself. AKCS purpose is owner-specific. New authorizations for other purposes fail.
Rotating key versions behind that reference requires retaining every version which protects
a retained record. A change of provider or key identity is a separately reviewed data migration.
Prove continuity by reading a prior encrypted record after replacing a credential and
denying use of the old authorization without waiting for a timer. Use synthetic keys only.

## Durable metadata

Allow a supervised operator to schedule an encrypted capture of the authorization inventory
outside Cloudflare using a pinned recipient and the reviewed deployment configuration.
Rehearse the snapshot before retaining it. Reject a partial query, deployment mismatch,
invalid grant, missing revocation history, count regression, stale capture or divergent
reference for the same owner. Protect archives and keep every previous copy on failure.
Do not give the job decryption credentials. Check decryption and reconstruction independently.
This metadata cannot replace encrypted object storage, key service backups or the custody root.

## One demo account on an isolated chain

Exercise the original account, vault-key authorization and a private record delegation together.
Use an ephemeral deployment, an in-memory migrated database, a simulated wrapping service
and synthetic data. Record the original encrypted object, account, key reference, grant
scope and expiry. Exercise a permitted action and a denied action through the vault Worker.
After credential loss, reject both a previously accepted session and a new presentation of
the retired grant, including immediately after the vault is reauthorized. Check warmed and
fresh caches without waiting for a timeout. Confirm a retained key version opens the exact
prior ciphertext. Recovery requires reviewed reissuance of both grants under current account
authority. Compare the new scope to the old and keep evidence of the old decisions. Do not
treat the old signed delegation itself as live authority or give the new grant a longer term.

A current vault-key authorization cannot validate an old delegate. Ask the estate's
authority reader for current custody, signatures and revocation on every protected
request. Use the act policy for the signature and critical freshness for revocation.
Do not reuse an earlier positive decision during the interval between retirement
and reauthorization, or after a new binding is in place. Preserve the estate's
epochless-account checks and audit evidence. Confirmed revocations stay denied.
