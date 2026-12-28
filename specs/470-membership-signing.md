# One signing operation per church membership

Spec 470 §5.1 · private Home pilot

Grace Church retains custody of its account. Its separately authenticated custody service
signs one approved `ApCredentialV1` statement for an admitted member. The steward can
withdraw approval. The church can revoke the steward’s delegation. The provider has no
account key, general-purpose signature API or right to sign an A2A message. Account proofs
use the pinned PKH suite. A session wire for an A2A message cannot substitute for a
credential signature or a fresh key-service release.

## Before release

The signer accepts a reservation order through a private service binding. It reconstructs
and checks the PKH scope, issuer, chain, subject, membership epoch, binding digest, credential
lifetime and pinned agreement. The issuance service independently checks the steward’s current
mandate, both membership decisions, holder consent, receipt for the subject’s proof of control, approval and reserved
status slots. The signer also requires the church's independent approval of the exact
`member` and `organization` claims from its own records. It rechecks these decisions at
dispatch. The custody service must also check the current issuance approval and key access grant for this exact
order and signing input. Earlier application checks alone cannot grant access to a key.

## Retry and failure behavior

1. The issuer's private store supplies an immutable secret salt and handles for the two
   reserved status slots. Build the approved body with the account library. Save the
   random credential and status UUIDs, custody epoch, body binding and operation references
   in one local SQL transaction before calling the custodian. A concurrent caller reuses
   these values. Credentials, private openings and signatures stay out of that database.
2. The operation key identifies the reservation across restarts. The custodian must
   durably bind that key to one exact digest, answer authenticated receipt lookups and
   process duplicate submissions idempotently. The signer checks for a prior receipt
   before any dispatch. Dispatch or retry after a five-second lease only if
   the custodian confirms that it has no such operation. An unavailable response cannot establish absence. Once the custodian
   has acknowledged a pending or signed operation, a later absence must stop the process. An
   unexpected digest or signature, expired approval, conflicting allocation or changed
   epoch blocks release. A recovery never changes the approved lifetime or body.
3. Check the original signature against the issuer's account at a fresh head using the
   configured independent account reader. Pin the resulting secured digest. Save only the
   exact bytes in protected issuer storage with a create-or-compare operation. Submit only
   the reservation, binding, agreement, validity bounds and salted commitment to the private publication queue.
   A retry after a lost storage or queue acknowledgment must confirm the original data.
   Report signed only when the queue confirms the job. A transport failure or unreadable
   reply leaves the job pending. An explicit refusal by the queue is permanent for that
   order. If a signature arrives after the last eligible batch or a batch is full, stop
   and surface a refusal. Never silently wait for a later slot or change the credential
   start time. The publisher must observe an authenticated inclusion before delivery.
   No credential data returns through this RPC.
4. Exercise concurrent retries, interrupted dispatch, unavailable and conflicting receipts,
   revoked delegations, withdrawn approvals, invalid signatures, state tampering, and lost storage and queue
   responses. Local tests simulate custody and protected storage. Deployment requires a
   service enforcing this contract with live revocation and durable operation recovery.

## Reference: smart-agent patterns to port

The previous `smart-agent/apps/org-mcp/src/api/credential.ts` separates the member's
request from the organization's issue action. Keep this separation and bind one
credential definition through the request and approval. Home uses PKH account proofs
and the church's own evidence in place of the earlier demo issuer.
