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
