# Direct organization issuance in the Home agent runtime

Spec 470 §5.1 · local integration · 28 December 2026

Maya asks Grace Church for proof of her membership. A steward uses a delegation from Grace Church to approve this membership credential. The church's A2A service runs the existing high-risk `credential.issue` action. The issuing account belongs to Grace Church. The endpoint can move. Harbor Estate may separately accredit Grace Church as an issuer the workshop recognizes without seeing Maya's membership.

## What the words mean

A DID identifies an agent in this profile. Proof of control shows that an account accepted a signature on one message. The VC conveys a signed claim about church membership. A VP shares evidence in response to the workshop’s request. Reserve **authority** for the delegation under which the steward acts and the entitlements checked when a resource is used. The existing `MembershipAuthority` and `ORGANIZATION_MEMBER_AUTHORITY` names identify the private issuance checks in code. A successful check creates no grant.

## Credential agreement and the steward’s delegation

### One membership credential by default

For a new membership use `credential.request` with `org` and `credentialType: "OrganizationMember"`. With no `accountProfile` this selects exactly one `ap-account-v1` credential. Derive both DIDs using `did:pkh` before asking for holder consent. Keep the organization, member, profile and chain fixed across approval, signing, retry and delivery. An A2A service or web identity has no effect on the choice.

The member’s agent checks standing, obtains a private request reference with the holder’s consent through `organizationMemberRequester` and deposits only the scoped request in the organization’s vault under `credential.request:organization:<profile>:<member>`. The configured provider must authenticate the issuer, obtain approval for the exact agreement, bind the holder’s proof of account control and store it privately. Reuse an existing pending request on retries. Keep the reference and control proof out of tool replies. The request does not delegate issuance to anyone.

A steward invokes `credential.issue` with the resolved organization and member addresses and `credentialType: "OrganizationMember"`. The agent resolves the exact private request in the organization’s vault after checking the mandate. An internal caller that already has the authenticated `requestDigest` can still pass it instead of the type. Passing both is ambiguous and must fail. An omitted profile and explicit `ap-account-v1` resolve identically before the mandate and reservation checks. An explicitly approved `ap-sa-v1` request requires that profile at both steps. A mismatch or absent provider stops the operation. Neither the request nor the delivery may create a parallel credential.

The pre-existing device-bound OpenAC contract uses a bare `org` or the legacy membership type for requests and no account fields for issuance. Account selectors cannot enter it. Separately approved mixed web credentials continue to use Federation. Keep Estate Member, Email Verified and Name Registered unchanged.

### Issue under the steward’s delegation

1. Require a signed-in steward, the harness's verified organization mandate, a matching organization and a separate person. Bind the selected delegation wire hash, steward and request to the issuance approval. Reject unattended calls. The ordinary high-risk approvals still apply.
2. Read the organization's own `org.membership:member:<address>` record through its grant. The record alone lacks the epoch, two decisions and current standing. Require the independent approval service to authenticate the current situation, admission and acceptance, the organization's approval to issue and the holder's current proof of account control for this exact request. It must consume the 60-second challenge atomically with the reservation or reconcile the existing reservation. A request alone cannot trigger signing. Refuse issuance for an expired or suspended membership.
3. The issuer pins its own profile and private status agreement. Reserve one operation per organization, person, type, profile and membership epoch. Pin the agreement, policy, mandate, approval and challenge digests on that reservation. A restart or a concurrent request can resume only the original approval and credential. A fresh observation may renew its read window. A changed admission or consent record must be reconciled separately. Before signing, the issuing service must recheck the steward's current delegation, membership epoch and issuance approval, enforce proof binding and apply the signer's own evidence gate. It exclusively owns recovery from a partially completed operation. An issuer must publish a private batch on its normal schedule even if it has no new members.
4. Verify the exact signed bytes with the holder's independent account verifier, including the private opening, issuer signature at issuance, issuer recognition, and current credential suspension and revocation. Require the exact `OrganizationMember` claim with subject id, organization account and `member: true`. The organization records an issuance receipt under `credential.issued:<digest>`. The member's agent uses its vault write grant to deposit those bytes and the protected opening once under a profile-specific `credential.received:` key. The reservation and issuer evidence stay private to the organization. A failed delivery leaves a recoverable issuance. The steward receives only the outcome. Never send a credential or opening through the tool result, public discovery or the estate's live-credential projection.

### Credential validity and the signing window

The steward approves exact `credentialValidFrom` and `credentialValidUntil` values in whole Unix seconds. Both are part of the reservation binding. The interval starts at or after admission, is nonempty, and ends no later than `membershipUntil`. Only sign and deliver a currently effective credential. Compare each timestamp on the returned credential with its approved UTC spelling, including the trailing Z and whole-second precision. A shorter lifetime also changes the signed statement and must be refused.

The observation window from `observedAt` through the instant before `freshUntil` lasts at most 60 seconds. A delayed private publication may require a fresh observation while retaining the exact same request, approval, credential lifetime and signed bytes. Once the credential or membership expires, do not deliver even when the observation is still fresh.

## Private service boundaries and scheduled publication

Split the three private bindings into separate execution contexts. The issuance service checks the organization’s admission decision and the member’s acceptance. The holder authenticates the private request, the consent revision and the destination. A signing service with its own grant reconciles each operation with the protected key service. Use the same approved credential start across a restart. Require membership to cover that instant and check the steward's delegation, issuance approval, holder consent and active membership at release.

Each service may keep an isolated SQLite index of digests, replay markers, allocated positions and execution receipts under its own grant. Use synchronous transactions for comparisons and state transitions. Keep the originals, status pages, salts, signed credentials, openings and batch drafts behind protected issuer or member storage. Restore operational state against that storage and chain history before resuming after data loss. An application record cannot create a delegation or entitlement.

The issuer station stores immutable artifacts under its reserved `credential.publication:organization:<agreement>:` namespace. A scoped internal grant and required audit must cover each access. Permit only a private allocation or signed artifact by reservation and a sealed draft by slot. Require an atomic create and compare on a lost acknowledgment. Refuse different bytes, a deleted record or an unauthorized read. Keep the ordinary vault tools and the steward inventory excluded.

### Publication clock

The operator arms a dedicated issuer and agreement clock before enrollment. A private queue pins the reservation, binding and salted commitment. Accept a job once, with enough remaining time and capacity for the next scheduled slot. Refuse an unserviceable job without changing the public schedule. The scheduler seals the ordered set once, including an empty set. New enqueues cannot alter a sealed batch. A running clock continues through suspension, reinstatement and revocation, independently of the issuance switch.

Before submission, durably stage the exact padded, signed batch, private witnesses and status pages under the operation reference. The private builder must return the same artifact on repeat. Check the agreement, previous digest, slot, operation and staged digest. Require a fresh, pinned finalized read before releasing any witness. Reconcile a lost submission with that read and a durable idempotency key. A fork, missed interval or delayed finality cannot silently skip a slot, replace evidence or substitute another agreement. Never advance a stalled clock by creating a member-specific public event. Recover an already finalized slot even if a local acknowledgement was lost. A late timer may reconcile an existing transaction but cannot submit a new one past the bound.

Exercise empty and full slots, private queue overflow, concurrent calls, interrupted staging and confirmation, deadlines, wrong histories, freshness and explicit rejection of replayed or altered evidence. Compare time waiting for an eligible batch with actual signing and verification work. Use local disposable accounts and test storage before connecting approved production bindings.

### Isolated worker

The private service Worker has no HTTP handler or public route. Bind the three named interactive entrypoints to Home. The optional delivery path uses its own narrower entrypoint. Derive Durable Object names from the operator's chain and organization pins. Never accept an instance name from a caller. Keep the reservation and signature ledgers stable across agreement changes. A clock belongs to one agreement. Only a maintenance binding with its own grant can arm that clock or block a withdrawn request. Only the private signer can request an operation from custody.

The station revalidates each signed job when sealing a slot. Persist any withheld reservations privately alongside the prepared batch. Never post a count or an explanation of a withheld job. Keep confirming an already posted slot before the following deadline. Refresh observers in bulk between batches when the head's freshness interval is shorter than the publication interval. Verify the local Worker alarm on a real clock separately from the accelerated account test.

## Configuration and tests

### Direct pilot

Keep the PKH pilot disabled unless the runtime has a strict, unexpired `ORGANIZATION_MEMBER_PILOT` setting, a private service for issuance checks, an independently bound holder service and an isolated signer. Pin one chain, church, credential definition, policy, agreement, standing limits and a bounded synthetic cohort. Restrict requests to that cohort before contacting its private providers. No exchange can ask for a weaker proof when a service is missing. There is no new public endpoint, discovery entry, grant or automatic issuance. Leave SA and pre-deployment profiles on their separately tested paths until approved readers are installed.

The holder service authenticates the issuer, obtains and retains the holder’s consent to receive the credential and keeps one request reference per accepted scope. A steward may act later. At release, the issuance service supplies independent current evidence from the active membership situation and two decisions, the signed steward approval for exactly that request and the issuer’s stored challenge and the subject’s proof of control. Bind the proof separately from the request so a delayed steward decision can obtain a fresh proof of account control before the first reservation. The signed proof of control expires in at most 60 seconds. An expired proof cannot establish current control.

The church’s service must compare the organization vault request with the approval and recheck all live evidence before reserving and signing. Validate the subject proof through the pinned account reader. Consume the nonce and reserve the operation together in durable issuer storage. An authenticated existing reservation may reconcile only the identical binding. Missing state and conflicting records must stop processing. The separate signing service must enforce its own evidence gate and sign once per reservation, including concurrent attempts and restarts. A signed reservation awaits a scheduled private batch. Only an authenticated result for that reservation may be delivered. The holder’s service checks its own consent, proof and private standing, then uses a scoped create-only grant with a deadline. No raw credential or private opening can pass through a tool reply.

Use two distinct authenticated services for issuer observations and holder verification. The holder must independently check private standing against a locally verified batch history. An unfamiliar opening, stale status answer, missing grant or withdrawal must refuse delivery. Preserve the existing email, name, estate, OpenAC and web issuance paths.

The runtime suite exercises the harness using synthetic accounts. Check repeated delivery, pending publication, source changes, expired approval, issuer substitution, revoked or unread evidence, a grant refusal and both profile selections. Test OpenAC separately with its existing request and issuance suites.

### What the runtime needs

| Setting or service | What it owns |
| --- | --- |
| `ORGANIZATION_MEMBER_PILOT` | A private, time-limited JSON configuration. Use the strict schema in `organization-member-providers.ts`. Each entry in `participants` is the digest of the complete canonical membership scope. Treat this list as sensitive even though it contains digests. |
| `ORGANIZATION_MEMBER_AUTHORITY` | Under a church grant, authenticate the two decisions, the membership epoch and the exact steward mandate. Keep the issuer's original challenge, control statement and private reservation. Record signed, scheduled and published states. |
| `ORGANIZATION_MEMBER_SIGNER` | Enforce an independent signing release, including the active mandate and one durable signing operation per approved binding. A lost acknowledgment must reconcile to the original signed bytes. |
| `ORGANIZATION_MEMBER_HOLDER` | Authenticate the request and consent revision, independently check issuer recognition, the issuer signature at issuance and current credential status, and bind one immutable deposit to the consent. Keep the private opening inside the holder's trust boundary. |

Each service needs its own grants. The runtime validates the approval and consent digests on the reservation. A fresh observation may advance the read window while preserving both decisions. The holder checks the same consent again at verification and deposit. The member’s in-Worker `internal.holder.organization` operation requires a current `vault:credential.received:*` grant, an active audit writer and a positive deposit claim. A throttle returns control to the ceremony so a fresh check precedes the next attempt. The holder reads back and compares the saved bytes. The organization cannot open the member’s copy. Generic tools and steward listings cannot read it or enumerate its key. Only the person's own inventory can show the stored notice.

For the optional private Home build follow [the private routing runbook](../docs/runbooks/private-home-routing.md). Existing Home builds preserve automatic estate issuance. In the trial a user can still explicitly request the earlier estate credentials. The membership badge reports **Stored** from the private inventory. It makes no live verification claim.

### Private service wiring

The implementation lives in `apps/agent-runtime/src/organization-member-worker.ts`. It is a separate module with no HTTP listener. No production deployment manifest enables it. Keep each named entrypoint available only to its intended caller.

| Caller | Private binding | Responsibility |
| --- | --- | --- |
| Home | `MembershipDecisions` | Review and sign the member consent or the steward approval with [independent private sources](470-membership-sources.md). Bind the real Ask mandate before showing a steward review. |
| Home | `MembershipAuthority` | Reconcile the church request and current mandate, independently verify subject control and reserve the exact approval. See [issuance checks](470-membership-authority.md). |
| Home | `MembershipHolder` | Authenticate the holder decision, check the same situation and verify consent to one exact deposit. See [consent](470-membership-consent.md). |
| Home | `MembershipSigner` | Sign or reconcile one reserved order. See [signing](470-membership-signing.md). |
| Home delivery | `MembershipDeliveryRelease` | Release one verified published order and recheck decisions. Bind as `ORGANIZATION_MEMBER_DELIVERY_SOURCE`. |
| Private delivery queue | `HomeMembershipDelivery` on Home | Finish a specific deposit. Bind as `HOME_MEMBERSHIP_DELIVERY`. |
| Decision and clock operators under grant | `MembershipMaintenance` | Arm the approved schedule before enrollment and fence withdrawals before acknowledging cancellation. Never give this binding to Home. |

The Worker uses four SQLite Durable Object namespaces for interactive delivery. Bind `APPROVALS`, `DECISIONS`, `SIGNATURES` and `SCHEDULE` to `MembershipApprovalDO`, `MembershipDecisionDO`, `MembershipSigningDO` and `MembershipClockDO` respectively. These objects are private to the service. A separate deployment per church and agreement keeps the clock and observer pins together. Preserve the original approval and signing ledgers when configuration changes. Keep earlier publication obligations alive.

| Protected source | Production connection required |
| --- | --- |
| `CHURCH_READS` | Authenticated, uncached organization vault and situation reads, decision and acceptance, independent mandate and control evidence, approved account reader |
| `HOLDER_READS`, `HOLDER_OBSERVER` | Holder consent, independent membership and account evidence, bulk standing history and issuer recognition policy. Bound pilots require `HOLDER_READS.confirmControl` for the member’s original challenge. |
| `ORGANIZATION_MEMBER_BOUND_HOLDER` | Optional [private account reader](470-bound-membership.md) for separately enrolled holders. Each participating service uses its own approved binding. |
| `SIGNER_READS`, `ISSUER_CUSTODY` | Independently derived claims and chain observation, operation-bound signing and durable key-service receipts. No general signing key in Home. |
| `ISSUER_STATION`, `PRIVATE_BATCHES` | Bind the private station in `apps/vault/src/organization-member-station.ts` under the issuer’s vault grant with required audit. Supply native status handles, current release for the exact signed item, private batch builder, independent finalized history and idempotent submission. Keep the signed bytes, paths and list positions in encrypted issuer storage. |

See [signed decisions, grant checks and installation planning](470-membership-sources.md) for the private adapters, offline checks and outstanding operator integrations.

Pin `ORGANIZATION_MEMBER_SCHEDULE` to the same approved agreement, first slot, interval, tree depth, publication delay and credential anchor limit. Never expose the test driver, substitute simulated approvals or install the local test wrapping key. Require a deployed source of current evidence and a tested recovery plan. Grant withdrawal and delivery are separate decisions. Interactive delivery resumes on a fresh steward invocation with the required delegation.

### Optional deposit after publication

Bind a fifth private SQLite namespace `DELIVERIES` to `MembershipDeliveryDO` and configure both delivery bindings above. Set `ORGANIZATION_MEMBER_AUTO_DELIVERY=enabled` on both Workers only for this path. Require `delivery: "after-publication"` in both the original signed steward approval and the member’s consent before reservation. Old approvals stay manual. After confirmation, a separate alarm can finish the same deposit after the steward signs out. No signing or enrollment methods are available on this path.

See [automatic delivery](470-automatic-membership-delivery.md), [the two queues](470-membership-outbox.md), [issuer checks](470-delivery-checks.md) and [Home’s private deposit](470-home-delivery.md).

### Run the comparison locally

Build the Spec 470 checkout including `organization`, `verifiable-credentials`, `chain-state-viem` and their dependencies. Use Node with `node:sqlite`, Forge and Anvil. From the Home repository root run the following command.

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/organization-member- test/credential-issue.test.ts test/credential-request.test.ts --disableConsoleIntercept
pnpm --filter @ap-home/vault exec vitest run test/organization-member-store.test.ts test/organization-member-station.test.ts
```

The ordinary tests use the installed PKH library. The opt-in cases load the built core for the SA comparison, signed private batches, local account contracts and workshop exchange. The path has no effect on Worker builds.

The local church, person, steward and workshop have distinct accounts. An empty slot precedes the first enrollment. The harness loses a reservation acknowledgment, recovers the original signature after a lost custody reply and retries concurrently. A lost publication acknowledgment is reconciled from finalized chain history before delivery. A missing holder grant, throttled write and lost vault acknowledgment each require a new attempt. The encrypted vault, member’s InteractionsDO checks and local audit chain are exercised. The workshop checks a fresh, consented presentation. A stale observer withholds verification until it refreshes the shared head, without any new publication. The original credential survives a church custodian change. Suspension, reinstatement and permanent revocation are enforced.

The test starts after mandate verification. Admission, approval sources, grant transport and the protected device are fixtures. Local disposable accounts execute on Anvil. A fixed test wrapping key protects test storage. SQLite reopens per transaction and the chain advances manually by 30 seconds per publication. A separate Miniflare test loads the actual Worker, calls the private bindings and runs two publication alarms four seconds apart and an independent delivery retry against a simulated station. The second chain trial reopens the queue after a lost acknowledgment and completes delivery after the original control challenge expires, without another steward invocation. Neither trial measures AP1 or proves network privacy with real users.

### Timing the local trial

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives AP_MEMBERSHIP_TIMINGS=20 \
  pnpm --filter @ap-home/agent-runtime exec vitest run test/organization-member-pilot.test.ts --disableConsoleIntercept
```

On 28 December 2026 the following elapsed times came from 20 sequential trials with fresh accounts. Percentiles use nearest ranks 10 and 19. The total is measured independently. Each run deliberately interrupts the operation, advances chain time, exercises refusals and recovers. These are local recovery measurements. They exclude login, human approval, real custody and network delays and the actual wait for a slot.

| Phase | p50 | p95 |
| --- | ---: | ---: |
| Member request | 8.2 ms | 13.0 ms |
| Approval to queue, including retry | 116.4 ms | 143.8 ms |
| Publication work, including reconciliation | 76.0 ms | 89.2 ms |
| Confirmed publication to verified storage, including retries | 113.0 ms | 142.7 ms |
| **Approval through verified storage** | **309.6 ms** | **366.0 ms** |
| Make first presentation with native account tools | 6.0 ms | 8.0 ms |
| Verify first presentation with native account tools | 9.7 ms | 12.4 ms |
| Make a repeat presentation with native account tools | 6.2 ms | 7.3 ms |
| Verify a repeat presentation with native account tools | 9.7 ms | 12.4 ms |
| Independent workshop creates the challenge | 16.0 ms | 20.3 ms |
| Home signs and releases the approved presentation | 15.7 ms | 20.0 ms |
| Independent workshop verifies the first reply | 21.1 ms | 29.3 ms |
| Independent workshop verifies a later reply | 21.6 ms | 29.7 ms |

The independent verifier reopens its local database on every call. It has already synchronized the scheduled batches. The first and later requests share the test process. Neither simulates a cold cloud start. The release measurement begins after consent. Human pairing, user review, file transfer and network latency are excluded. The later request follows a change in issuer control and membership reinstatement.

A fixed 30-second cadence can consume almost 30 seconds before a transaction even starts. With uniformly distributed arrivals the theoretical median slot wait is 15 seconds and p95 is 28.5 seconds, before finality. The equivalent waits on a four-second clock are 2 and 3.8 seconds. The shorter clock requires 7.5 times as many submissions, including idle periods. It needs its own cost, capacity, finality and privacy trial. Keep Home usable and label the request pending until the holder verifies and saves the credential. Never claim verified status based on a signature alone.

## Reference: smart-agent patterns to port

`smart-agent/apps/org-mcp/src/api/credential.ts` selects the credential definition at offer time. Keep the type and holder request bound through issue. Derive facts from the organization's records, remove the legacy default profile for account requests and verify the steward's delegation and the church's issuance approval before signing.

## Optional enrollment before account deployment

See [Private organization membership before a person’s account is deployed](470-bound-membership.md) for the separate PKH agreement, explicit releases and private reader bindings. The original deployed path stays the default.
