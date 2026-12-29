# Home delivery of a published organization membership

[Spec 470](470-direct-organization-membership.md) · [Private delivery queue](470-membership-outbox.md)

Grace Church has approved a membership credential and the person has consented to its automatic delivery. After the church publishes the private status batch, Home can finish the deposit even if the steward has signed out. This step cannot admit a member, create a credential, sign a second copy, acquire a grant or approve a presentation. The person's agent can remain nameless. The estate provides Home services while the church remains the issuer.

## Service boundary

Bind the delivery queue privately to the Home Worker entrypoint `HomeMembershipDelivery`. Its only operation, `deliver`, takes the reservation, binding digest and agreement digest. A job carries no principal, session, credential, vault path or signing key. There is no HTTP route or bearer token. Return only `delivered`, `refused` or `retry`. Keep member identifiers, record keys, openings and service errors out of diagnostic logs and replies.

Home requires the exact switch `ORGANIZATION_MEMBER_AUTO_DELIVERY=enabled`, a current PKH pilot on its chain, a private `ORGANIZATION_MEMBER_DELIVERY_SOURCE` and a separately bound `ORGANIZATION_MEMBER_HOLDER`. Disable delivery by removing the switch. Existing manual issuance and reconciliation remain available under their own checks. Never reuse a steward session or contact the signer from this entrypoint.

## One deposit

1. Validate the job against the pinned agreement. Retrieve the published order from the church's private source. Recheck the original approval, automatic delivery permission, current membership and exact holder request. Use the church's current grant for fresh reads of its request and roster.
2. Use the member's existing verifier to check consent, signature, issuer trust, publication, suspension and revocation. The church cannot supply the holder's verdict.
3. Under the church's grant, store only its existing issuance receipt at the digest of the secured credential. Check for an identical receipt before creating one. Only explicit absence permits creation. A conflicting record stops delivery. Lost acknowledgments can be reconciled by reading the immutable receipt on a fresh attempt. Require the existing InteractionsDO audit chain on private receipt reads and writes, including reconciliation. Keep the receipt body in the vault and use only its request digest for correlation.
4. Deposit through `internal.holder.organization` on the member's InteractionsDO. Retain the current grant, required audit, consent revision, deadline, create-only write and exact read-back checks. The issuer's generic record access never opens a holder record.
5. Withhold success on an uncertain write, missing audit, unavailable evidence or changed consent. A transient failure can be retried by the queue. Each attempt repeats the checks and uses the same published bytes.

## Acceptance

Exercise disabled and mismatched bindings, unexpected fields, an expired pilot, a changed agreement and attempts to cross church or member boundaries. Verify receipt replay, conflicting bytes, missing replies, grant refusal, audit failure and redaction of membership keys and upstream errors. A successful retry must leave one church receipt and one member credential.

## Reference: smart-agent patterns to port

`smart-agent/apps/org-mcp/src/api/credential.ts` separates the offer and the issuer's work. Keep the original request intact through delivery. Use Home's existing account verifier, private standing and member vault for this pilot.
