# Holder consent for a private organization credential

[Home membership](470-direct-organization-membership.md) · Spec 470 §5 · PKH pilot

Maya can ask for one Grace Church membership credential. Her consent to store it is separate from consent to share a presentation, a vault read grant or a delegation to act for the church. A steward can approve issuance only after Maya has made that decision. An approval for Grace Church never covers another organization.

## Private service

Run `organizationMemberConsentService` behind `ORGANIZATION_MEMBER_HOLDER`. Only the existing private runtime and the member's grant-checked vault operation can use these methods. Give the service its own bounded pilot settings, clock, SQLite writer and independent verification readers. Do not share the issuer's private evidence service. Install no public route or new grant.

- The member's authenticated vault reader supplies a fresh decision under the owner’s current vault read grant. It binds the exact owner, membership scope digest, consent and digest of the accepted membership situation. The reader verifies that the decision came from the owner. It must never take this envelope from an RPC argument, steward, directory, unauthenticated vault entry or cached browser session. It returns an explicit `withdrawn` decision on cancellation. A lost read or ambiguous decision cannot establish consent.
- The holder's independently authenticated private reader checks that the holder recognizes the church as an issuer for this agreement. Under a read grant it resolves the exact member and organization in the active membership situation. It supplies the scope digest, current admission and acceptance references, epoch, admission time, membership end and a read window of at most 60 seconds. The church’s private issuance service uses `consentForSituation` to compare the church’s own current situation digest with the exact version the member accepted. No workshop request uses the roster reader.
- The holder's account reader, issuer recognition policy, issuance anchor and private standing checks stay independent of the signing service. The existing holder verifier checks the actual signed credential and original opening against those sources before creating a vault record.

## Recovery and withdrawal

Only `prepare` may register a request. A retry under the identical authenticated decision gets the original random reference. Check the configured cohort, exact PKH scope, issuer, definition, policy, time limits and agreement before returning a reference. Read the owner decision again after the independent observation. A stale read, changed consent or expired window stops delivery.

Use one serialized writer per holder service. Keep the latest observed revision and decision digest per scope, an immutable request binding for each membership epoch and the destination and record commitments of each claimed deposit. Store the original consent and credential only in the member's vault. Keep even the operational digests private. Enforce monotonic revisions across the scope. A withdrawal persists across process restarts. Contradictory decisions at one revision block that revision. A changed decision cannot reuse an existing request. Reconciliation of a previously reserved epoch requires a separate ceremony.

`claimDeposit` binds the canonical destination and exact record digest after fresh checks under the same SQLite transaction as the revision and request comparison. It allows only byte-identical retries under active consent. The transaction is the holder's release point. The existing single-writer vault operation separately checks the current grant, audit writer, absence and deadline before the write and compares the record on retry. The two stores do not share a transaction. A lost acknowledgment cannot change the approved deposit. A withdrawal observed before the claim stops it. The authenticated cancellation path must call `withdrawMembershipConsent` on the same writer before acknowledging withdrawal. It records a revision barrier even if an in-flight read has yet to return.

## Acceptance

Exercise concurrent conflicting deposits, replay after SQLite reopen, a changed or withdrawn decision during observation, a stale decision after withdrawal, new membership epoch, missing evidence, incorrect owner and pins, expired consent, malformed deposit and retry after a lost acknowledgment. Inspect the operational tables for accidental storage of raw private information. Test grants and the encrypted write separately in the integrated Home pilot.
