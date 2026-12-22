# Issuer status recovery

This is the Home storage and publication adapter for [spec 462 §6](https://github.com/agentictrustlabs/agenticprimitives/pull/799). It extends the issuer setup in [Home #296](https://github.com/agentictrustlabs/ap-home/pull/296). Live activation is pending external authorization, head verification and the independent readback ceremony.

## Deployment modes

- A fresh issuer declaration explicitly selects `bootstrap`. This mode serves initial empty lists while the issuer remains ineligible to issue credentials. A previous preview declaration without a mode must be reconciled by the issuer operator before upgrade. Never infer an empty registry from a missing record.
- A `vault` declaration requires an authenticated status source for reads and scheduled publication. Missing sources fail closed even if a list is cached. The build preserves a declared mode. A surviving vault-mode cache entry also blocks accidental downgrade. The release operator must prevent downgrade independently of the cache.

Do not switch live traffic until the approved release binds the same issuer account, chain, signing facets and authority source on every route. The runtime has no default live authority or source. A new status record cannot be created through a general vault write.

## Private record and authorization

1. The issuer's harness verifies its live mandate, the credential's original issuance, policy, holder binding and unique slot reservations. Require the issuer's exact vault read and write scope, including authorization for the already recorded issuance. The app-wide grant is unchanged.
2. Use `issuerStatusStore` only within that verified vault context. Its load port captures the revisions of the encrypted issuance and history. Feed it to the released `commitCredentialStatus` together with a fresh authorization decision for the exact operation and observed head. The store guards both versions in one statement.
3. The issuer's durable operation journal must signal pending publication before a change can affect a protected decision. A successful private write is still pending. A retry reuses the same operation ID. Conflicts require authoritative reconciliation.
4. An authorized projector feeds the complete histories and independently committed head to `restoreCredentialStatusSlots`. Only slot states may cross to the publisher. Keep issuer histories, private receipts, operation IDs, subjects and evidence out of the serving database.

## Public readback

`IssuerStatusSource.current` must verify the latest finalized head, issuer, sequence and freshness. Pending publication or stale evidence returns no head. Each credential in this pilot requires one slot per suite. Both Bitstring lists use the VC-JWT slot. The Token Status List uses its own slot. The publisher checks live facets, signs the full set, checks for a head change, writes one guarded cache row and rechecks before serving. Its local digest catches damaged cache contents and key rotation. It is insufficient evidence for a relying party to authenticate a public revision.

Before activation, bind all three signed payloads to a signed public revision, verify external reads from a separate operator and retain the publication receipt. Rehearse interrupted writes, authority withdrawal, missing history, rollback and cache loss. Never infer current validity from an empty cache, a prior receipt or a working Home. The Studio recovery rehearsal uses disposable SQLite storage, signing fixtures and simulated authority and finality.
