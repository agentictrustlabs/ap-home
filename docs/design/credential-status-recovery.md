# Issuer status recovery

This is the Home storage and publication adapter for [spec 462 §6](https://github.com/agentictrustlabs/agenticprimitives/blob/master/specs/462-federated-badges-and-portable-authority.md). It extends the issuer setup in [Home #296](https://github.com/agentictrustlabs/ap-home/pull/296). Live activation is pending external authorization, head verification and the independent readback ceremony.

## Deployment modes

- A fresh issuer declaration explicitly selects `bootstrap`. This mode serves initial empty lists while the issuer remains ineligible to issue credentials. A previous preview declaration without a mode must be reconciled by the issuer operator before upgrade. Never infer an empty registry from a missing record.
- A `vault` declaration requires private `ISSUER_STATUS_VAULT` and `ISSUER_STATUS_REVISION` bindings for reads and scheduled publication. Missing sources fail closed even if a list is cached. The build preserves a declared mode. A surviving vault-mode cache entry also blocks accidental downgrade. The release operator must prevent downgrade independently of the cache.

Do not switch live traffic until the approved release binds the same issuer account, chain, signing facets and authority source on every route. The runtime has no default live authority or source. A new status record cannot be created through a general vault write.

## Private record and authorization

1. The issuer's harness verifies its live mandate, the credential's original issuance, policy, holder binding and unique slot reservations. Require the issuer's exact vault read and write scope, including authorization for the already recorded issuance. The app-wide grant is unchanged.
2. Use `issuerStatusStore` only within that verified vault context. Its load port captures the revisions of the encrypted issuance and history. Feed it to the released `commitCredentialStatus` together with a fresh authorization decision for the exact operation and observed head. The store guards both versions in one statement.
3. The issuer's durable operation journal must signal pending publication before a change can affect a protected decision. A successful private write is still pending. A retry reuses the same operation ID. Conflicts require authoritative reconciliation.
4. An authorized projector feeds the complete histories and independently committed head to `restoreCredentialStatusSlots`. Only slot states may cross to the publisher. Keep issuer histories, private receipts, operation IDs, subjects and evidence out of the serving database.

## Private service bindings

`createVaultStatusSource` runs in the issuer vault. The operator binds the issuer, list identifiers, clock, authorized record reader, independently finalized head and Core’s `restoreCredentialStatusSlots`. The finality reader must check a durable operation journal across restarts. Set pending before accepting a mutation. Release a projection only when the complete new commitment has finalized. Track independent observation separately from this step.

Each call checks the signed-in service’s mandate and scope for enumeration, each issuance and history, and release. Evidence must be authenticated, finalized, free of pending changes and fresh within a five-minute window. The vault replays the full inventory against the expected count and digest even for cached responses. This costs work proportional to the issuer inventory. A matching count alone would miss a replaced row. Missing, changed or conflicting records block service. A process-local sequence guard supplements the independent finality source.

Expose only `current()` through `ISSUER_STATUS_VAULT` to the serving Worker. Bind the full vault port privately to `createStatusPublisher` in the isolated issuer service. Its `publish()` method accepts no arguments. It selects the issuer, head, slots, URLs, keys and common whole-second validity window itself. The service checks the grant before signing each list, verifies the returned signatures with the approved facets, then requests one signed revision. Keep the two list keys restricted to `ES256_STATUS_SHA256` and use separate purpose-limited external custody for the revision. Never provision a raw signing key on Home.

`ISSUER_STATUS_REVISION` exposes `publish()` and `verifyRevision(token,input)`. Bind the latter to Core’s `verifyStatusRevision` with the approved publication key and current time. A failed check leaves the previous set unavailable for the new sequence. The runtime checks the current head, signed revision, validity and live facets even on a cache hit. One conditional write replaces all four documents in OPS. Missing bindings, rollback, a changed grant or stale evidence produce HTTP 503. Only bootstrap uses the runtime list signer directly.

## Public readback

Serve `/status/revision` as `application/ap-status-revision+jwt` with `Cache-Control: no-store`. It binds the issuer account, revision URL, sequence, timestamps and the exact URL and SHA-256 digest of each signed list. VC-JWT uses Bitstring revocation and suspension lists. SD-JWT uses a Token Status List with a separate random slot. No private inventory, slot or subject is part of the revision.

An independent reader pins the issuer, Home origin, two list keys, revision key and finalized sequence. It checks the DID methods and signed lists, verifies the revision against those exact bytes, and reads the DID, revision and finality again. Keep the observation in the issuer vault under `credential.publication:<receipt digest>` only after verifying the observer’s independent evidence for that receipt and the live issuer grant for that record. Repeating the same observation returns the original record. A fresh observation of a re-signed publication is distinct. General vault tools cannot list, read, replace or delete these records. A receipt records what was observed at that time. Protected actions still require a current check.

The Studio `credentials recovery` rehearsal exercises the encrypted records, cache and Home handlers on loopback HTTPS. It uses synthetic grants, a local journal, simulated finality and a simulated observer. Before activation, install compatible released Core packages, configure the live entitlement and finality readers, provision separately authorized publication custody, and verify all four responses with another operator. No estate declaration or signing permission changes as a result of the rehearsal.
