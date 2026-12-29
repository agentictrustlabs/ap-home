# Automatic delivery after private publication

[Spec 470 direct membership](470-direct-organization-membership.md) · local implementation · 28 December 2026

Grace Church can complete a previously approved delivery after its standing batch reaches finality. The operator must enable this path explicitly. Admission into the publication queue, confirmation and the private handoff each require that switch. Turning the switch on cannot enroll an older request. The actual delivery must independently confirm the original permission for automatic delivery, current issuer approval, fresh status and consent, the exact holder and the current vault grant. A queue entry grants no permissions.

## Two durable steps

1. At intake the publisher remembers whether this order was eligible and when the credential expires. In the transaction confirming a slot and advancing the clock, append one outbox entry for each eligible, unexpired, included job. Exclude withheld jobs. A rollback must leave neither a partial handoff nor a confirmed slot. The scheduler's public payload and cadence stay independent of deliveries.
2. After publication, run a bounded private handoff in the background. Retry an unacknowledged transfer on a later drain. The receiver acknowledges only a matching, durably enqueued job with a scheduled wake or a matching terminal entry. Preserve terminal outcomes on duplicate admission. Scope every transfer to the reservation digest, binding digest and pinned agreement digest. Keep credentials, witnesses, subject identifiers, grants and decision records out of both queues.

## Recovery

The receiver has its own SQLite writer and alarm. Each alarm leases up to 16 jobs for 30 seconds and schedules recovery before calling the delivery code. The delivery code must be idempotent. For instance, a retry after a lost vault receipt can confirm exactly the previously deposited bytes. Recheck the current clock, issuer approval and holder consent on every attempt. Never re-sign or extend a permission. A worker may update only the lease it acquired. Delay transient retries by 1, 2, 4, 8, 16, 30 and 30 seconds. Explicit refusal, verified delivery and exhaustion of eight attempts are terminal for that automatic job. A terminal refusal records a stop to automation. It makes no assertion about a lost write. Manual reconciliation still checks the steward’s delegation.

A failed handoff, lost acknowledgment, unavailable destination or slow delivery must not rewrite a sealed batch or postpone the next clock tick. Disable dispatch and processing together during rollback. Keep the digest indexes for recovery. They are serving state only. Restoring lost indexes requires reconciliation with protected records and approved history.

## Reference: smart-agent patterns to port

The earlier `smart-agent/apps/org-mcp/src/api/credential.ts` separates the request from issuance. Keep the identity and approval of that request stable across a later delivery. Home also checks the independent holder and confirmed private batch before saving.
