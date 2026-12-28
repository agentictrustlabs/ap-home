# Deliver a church membership credential after publication

[Spec 470 direct membership](470-direct-organization-membership.md) · Local PKH pilot

Maya requests proof of her membership in Grace Church. She agrees to let her agent save this particular credential after the church publishes the next scheduled batch. The steward approves that exact request and delivery. The church signs once. Maya can leave Home. Once the batch is final, her agent independently checks the credential and saves it in her private vault. The steward can finish the original approval without coming back to press Issue a second time.

## Who agrees to what

The church approves issuing a credential for one membership, with an exact subject, issuer, mandate, request, policy and validity interval. The holder consents to its receipt. Both protected decisions must explicitly include `delivery: "after-publication"` before reservation. This field participates in the existing approval and consent digests. Omitting either choice preserves the interactive procedure. A deployment switch alone cannot grant permission. An old approval cannot be upgraded by a queue, a new client, a change of route or a later grant.

The credential proves membership. The presentation proves the holder responded to a particular request. Neither delegates authority or creates an entitlement. The steward’s delegation must cover the church’s action. Maya’s current vault grant must permit the private deposit. No session token, key, signature, raw approval, email or roster goes into the delivery queue. The delivery process cannot enroll a member, issue or replace a credential, act as a steward, change a grant or share a presentation. A workshop still needs a new request and Maya’s separate agreement to present.

## Handling a confirmed batch

1. Confirm the required batch with the pinned finalized reader. The publisher records work for eligible, non-withheld reservations in the same transaction as confirmation. Send only the reservation, binding digest and agreement digest to the independent delivery queue. Signing and delivery run separately from the publication clock.
2. Resolve the original order privately in the issuer station. Require both delivery choices, the matching nonce receipt, the exact approval and consent revision, continuing mandate and membership, eligible pilot, current validity and the authenticated published artifact. Refresh observations only. Keep the original credential start, agreement, subject, status allocation and signature.
3. Home accepts the reference over a private binding. Confirm the approved chain, church, participant, request and standing. Use the existing holder checks for signature, claims, trust, historical account control, status and freshness. Recheck approval and consent immediately before recording the receipt and before requesting the deposit. Require the same holder decision again at the protected write. Use the existing owner grant and audit path.
4. A lost reply can retry the same bytes. Reconcile an immutable matching receipt and the original owner record before reporting success. Stop on a conflicting reference, invalid proof, removed approval, changed membership, suspension or revocation. A temporary outage or ambiguous write can retry within bounds. No retry extends permission. Preserve the existing manual path when automatic delivery is disabled.

## Verification

Exercise synthetic PKH accounts, encrypted vault storage, a distinct steward and workshop, independent local chain readers, restarted queue writers, stale observations, revoked permission, changed requests, duplicate notifications and failure after a successful deposit. Check a private Worker alarm independently with synthetic services. No public endpoints or live deployment settings change.

## Reference: smart-agent patterns to port

The separate offer and issue actions in `smart-agent/apps/org-mcp/src/api/credential.ts` keep one definition throughout the exchange. Preserve the same separation here. Resume only delivery of the already issued credential.
