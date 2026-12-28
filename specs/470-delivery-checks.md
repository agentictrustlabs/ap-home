# Delivering a published church membership credential

Spec 470 §5.1 · private pilot · 28 December 2026

Maya can consent to storing her Grace Church credential in her agent’s private vault when the church's scheduled batch is final. A church steward must separately approve that delivery. Each opts in with `delivery: "after-publication"` on the original authenticated decision. Each decision's digest is already part of the reservation. If either person omits the choice, the existing steward-initiated flow remains available. A subsequent opt-in changes the decision digest and cannot enable unattended delivery of that reservation.

## Preserve the issuer's private order

Save the exact validated order beside the signed credential, commitment, reservation and binding in the existing protected issuer artifact. The order contains only digests of the mandate, approval, consent and proof of control. Keep the opening separate. Check the issuer, subject, agreement, definition, policy, lifetime, scope, reservation and binding against the signed bytes and private allocation before saving. A retry may have a different observation window. Keep the first artifact immutable and compare everything except the two observation timestamps. A pre-existing artifact without an order remains usable by the existing manual path and cannot be backfilled from a job.

The only new issuer station read takes three digests, `reservation`, `bindingDigest` and `agreementDigest`. It returns the original order privately to the service that checks issuance. Keep the order and credential out of the scheduler, publication job, operational database, public projections and tool results. The read does not return the credential or permit delivery.

## Renew the observation at delivery

1. Check the pinned agreement and the existing reservation receipt, including consumed nonce digest and status positions. Require the original order to match the reference and its own scope and binding. Never create a reservation, reuse a subject challenge, sign again or change a lifetime.
2. Read current organization standing and both membership decisions, roster and request, steward approval, issuing mandate, holder consent and pilot eligibility. Check both delivery choices and require the identical original decision digests, membership epoch and issuance approval fields. Reject stale, changed, expired or withdrawn decisions.
3. Construct a temporary copy with only `observedAt` and `freshUntil` from the fresh evidence. The observation lasts at most 60 seconds, bounded by the earliest applicable expiry. The stored order is unchanged. Recheck the reservation, withdrawal fence and time after the authenticated publication read. Release the order, original credential and opening only for a confirmed publication.
4. Before recording the church’s receipt and again before requesting the deposit, check current approval and consent without reopening the published credential. The holder independently verifies the issuer signature at issuance, issuer recognition and current credential status. The member’s vault separately checks its write grant and the holder’s consent to storage. An unavailable dependency must propagate a failure for retry. A denied or missing approval, absent order or unverifiable binding releases nothing.

## Tests

Exercise delayed publication past the original observation and control challenge, concurrent or retried saves, changed approvals, absent opt-in on either side, expired evidence during a read, mismatched digests, withdrawal, service errors and legacy manual delivery. Verify that the original SQL receipts and private order remain unchanged.

## Reference: smart-agent patterns to port

The earlier `smart-agent/apps/org-mcp/src/api/credential.ts` separates the organization's issuance role from the recipient. Keep that separation and use the current protected issuer station and holder service for release. The shared estate gains no access to the church's roster.
