# Direct organization issuance in the Home agent runtime

Spec 470 §5.1 · local integration · 28 December 2026

Maya asks Grace Church for proof of her membership. A steward approves issuing it under the church's authority. The church's A2A service runs the existing high-risk `credential.issue` action. The issuing account belongs to Grace Church. The endpoint can move. Harbor Estate may separately certify Grace Church to the workshop without seeing Maya's membership.

## Agreement and authority

### One membership credential by default

For a new membership use `credential.request` with `org` and `credentialType: "OrganizationMember"`. With no `accountProfile` this selects exactly one `ap-account-v1` credential. Derive both DIDs using `did:pkh` before asking for holder consent. Keep the organization, member, profile and chain fixed across approval, signing, retry and delivery. An A2A service or web identity has no effect on the choice.

The member’s agent checks standing, obtains a private holder-authorized request reference through `organizationMemberRequester` and deposits only the scoped request in the organization’s vault under `credential.request:organization:<profile>:<member>`. The configured provider must authenticate the issuer, obtain approval for the exact agreement, bind the holder control proof and store it privately. Reuse an existing pending request on retries. Keep the reference and control proof out of tool replies. Requesting membership evidence grants no authority to issue it.

A steward invokes `credential.issue` with the resolved organization and member addresses and `credentialType: "OrganizationMember"`. The agent resolves the exact private request in the organization’s vault after checking the mandate. An internal caller that already has the authenticated `requestDigest` can still pass it instead of the type. Passing both is ambiguous and must fail. An omitted profile and explicit `ap-account-v1` resolve identically before the mandate and reservation checks. An explicitly approved `ap-sa-v1` request requires that profile at both steps. A mismatch or absent provider stops the operation. Neither the request nor the delivery may create a parallel credential.

The pre-existing device-bound OpenAC contract uses a bare `org` or the legacy membership type for requests and no account fields for issuance. Account selectors cannot enter it. Separately approved mixed web credentials continue to use Federation. Keep Estate Member, Email Verified and Name Registered unchanged.

### Issue under steward authority

1. Require a signed-in steward, the harness's verified organization mandate, a matching organization and a separate person. Bind the selected wire hash, steward and request into authorization. Reject unattended calls. The ordinary high-risk approvals still apply.
2. Read the organization's own `org.membership:member:<address>` record through its grant. The record alone lacks the epoch, two decisions and current standing. Require the independent approval service to authenticate the current situation, admission and acceptance, the organization's issuing authority and current holder proof of control for this exact request. It must consume the 60-second challenge atomically with the reservation or reconcile the existing reservation. A request grants no signing authority. An expired or suspended membership cannot issue.
3. The issuer pins its own profile and private status agreement. Reserve one operation per organization, person, type, profile and membership epoch. Pin the agreement, policy, mandate, approval and challenge digests on that reservation. A restart or a concurrent request can resume only the original authorization and credential. A fresh observation may renew its read window. A changed admission or consent record must be reconciled separately. Before signing, the issuing service must recheck live authority, epoch and approval, enforce proof binding and apply the signer's own evidence gate. It exclusively owns recovery from a partially completed operation. An issuer must publish a private batch on its normal schedule even if it has no new members.
4. Verify the exact signed bytes with the holder's independent account verifier, including the private opening, issuer history and trust, current suspension and revocation. Require the exact `OrganizationMember` claim with subject id, organization account and `member: true`. The organization records an issuance receipt under `credential.issued:<digest>`. The member's own grant deposits those bytes and the protected opening once under a profile-specific `credential.received:` key. The reservation and issuer evidence stay private to the organization. A failed delivery leaves a recoverable issuance. The steward receives only the outcome. Never send a credential or opening through the tool result, public discovery or the estate's live-credential projection.

### Credential validity and the signing window

The steward approves exact `credentialValidFrom` and `credentialValidUntil` values in whole Unix seconds. Both are part of the reservation binding. The interval starts at or after admission, is nonempty, and ends no later than `membershipUntil`. Only sign and deliver a currently effective credential. Compare each timestamp on the returned credential with its approved UTC spelling, including the trailing Z and whole-second precision. A shorter lifetime also changes the signed statement and must be refused.

The observation window from `observedAt` through the instant before `freshUntil` lasts at most 60 seconds. A delayed private publication may require a fresh observation while retaining the exact same request, approval, credential lifetime and signed bytes. Once the credential or membership expires, do not deliver even when the observation is still fresh.

## Private service boundaries and scheduled publication

Split the three private bindings into separate execution contexts. The authority authenticates the organization and admission decisions. The holder authenticates the private request, the consent revision and the destination. An independently authorized signing service reconciles each operation with the protected key service. Use the same approved credential start across a restart. Require membership to cover that instant and require current authorization, current consent and active membership at release.

Each service may keep an isolated SQLite index of digests, replay markers, allocated positions and execution receipts under its own grant. Use synchronous transactions for comparisons and state transitions. Keep the originals, status pages, salts, signed credentials, openings and batch drafts behind protected issuer or member storage. Restore operational state against that storage and chain history before resuming after data loss. No app-local row confers authority.

The issuer station stores immutable artifacts under its reserved `credential.publication:organization:<agreement>:` namespace. A scoped internal grant and required audit must cover each access. Permit only a private allocation or signed artifact by reservation and a sealed draft by slot. Require an atomic create and compare on a lost acknowledgment. Refuse different bytes, a deleted record or an unauthorized read. Keep the ordinary vault tools and the steward inventory excluded.

### Publication clock

The operator arms a dedicated issuer and agreement clock before enrollment. A private queue pins the reservation, binding and salted commitment. Accept a job once, with enough remaining time and capacity for the next scheduled slot. Refuse an unserviceable job without changing the public schedule. The scheduler seals the ordered set once, including an empty set. New enqueues cannot alter a sealed batch. A running clock continues through suspension, reinstatement and revocation, independently of the issuance switch.

Before submission, durably stage the exact padded, signed batch, private witnesses and status pages under the operation reference. The private builder must return the same artifact on repeat. Check the agreement, previous digest, slot, operation and staged digest. Require a fresh, pinned finalized read before releasing any witness. Reconcile a lost submission with that read and a durable idempotency key. A fork, missed interval or delayed finality cannot silently skip a slot, replace evidence or substitute another agreement. Never advance a stalled clock by creating a member-specific public event. Recover an already finalized slot even if a local acknowledgement was lost. A late timer may reconcile an existing transaction but cannot submit a new one past the bound.

Exercise empty and full slots, private queue overflow, concurrent calls, interrupted staging and confirmation, deadlines, wrong histories, freshness and explicit rejection of replayed or altered evidence. Compare time waiting for an eligible batch with actual signing and verification work. Use local disposable accounts and test storage before connecting approved production bindings.

### Isolated worker

The private service Worker has no HTTP handler or public route. Bind only the three named runtime entrypoints to Home. Derive Durable Object names from the operator's chain and organization pins. Never accept an instance name from a caller. Keep the reservation and signature ledgers stable across agreement changes. A clock belongs to one agreement. An independently authorized maintenance binding alone arms that clock or fences a withdrawn request. Only the private signer can request an operation from custody.

The station revalidates each signed job when sealing a slot. Persist any withheld reservations privately alongside the prepared batch. Never post a count or an explanation of a withheld job. Keep confirming an already posted slot before the following deadline. Refresh observers in bulk between batches when the head's freshness interval is shorter than the publication interval. Verify the local Worker alarm on a real clock separately from the accelerated account test.

## Configuration and tests

### Direct pilot

Keep the PKH pilot disabled unless the runtime has a strict, unexpired `ORGANIZATION_MEMBER_PILOT` setting, a private authority, an independently bound holder service and an isolated signer. Pin one chain, church, credential definition, policy, agreement, standing limits and a bounded synthetic cohort. Restrict requests to that cohort before contacting its private providers. No exchange can ask for a weaker proof when a service is missing. There is no new public endpoint, discovery entry, grant or automatic issuance. Leave SA and pre-deployment profiles on their separately tested paths until approved readers are installed.

The holder service authenticates the issuer, obtains and retains consent and keeps one request reference per accepted scope. A steward may act later. At release, the authority supplies independent current evidence from the active membership situation and two decisions, the signed steward approval for exactly that request and the issuer’s stored challenge and subject proof. Bind the proof separately from the request so a delayed steward decision can obtain fresh control before the first reservation. The signed control expires in at most 60 seconds. Never treat an expired statement as a new authorization.

The church’s service must compare the organization vault request with the approval and recheck all live evidence before reserving and signing. Validate the subject proof through the pinned account reader. Consume the nonce and reserve the operation together in durable issuer storage. An authenticated existing reservation may reconcile only the identical binding. Missing state and conflicting records must stop processing. The separate signing service must enforce its own evidence gate and sign once per reservation, including concurrent attempts and restarts. A signed reservation awaits a scheduled private batch. Only an authenticated result for that reservation may be delivered. The holder’s service checks its own consent, proof and private standing, then uses a scoped create-only grant with a deadline. No raw credential or private opening can pass through a tool reply.

Use two distinct authenticated services for issuer observations and holder verification. The holder must independently check private standing against a locally verified batch history. An unfamiliar opening, stale status answer, missing grant or withdrawal must refuse delivery. Preserve the existing email, name, estate, OpenAC and web issuance paths.

The runtime suite exercises the harness using synthetic accounts. Check repeated delivery, pending publication, source changes, expired approval, issuer substitution, revoked or unread evidence, a grant refusal and both profile selections. Test OpenAC separately with its existing request and issuance suites.

### What the runtime needs

| Setting or service | What it owns |
| --- | --- |
| `ORGANIZATION_MEMBER_PILOT` | A private, time-limited JSON configuration. Use the strict schema in `organization-member-providers.ts`. Each entry in `participants` is the digest of the complete canonical membership scope. Treat this list as sensitive even though it contains digests. |
| `ORGANIZATION_MEMBER_AUTHORITY` | Under a church grant, authenticate the two decisions, the membership epoch and the exact steward mandate. Keep the issuer's original challenge, control statement and private reservation. Record signed, scheduled and published states. |
| `ORGANIZATION_MEMBER_SIGNER` | Enforce an independent signing release, including the active mandate and one durable signing operation per approved binding. A lost acknowledgment must reconcile to the original signed bytes. |
| `ORGANIZATION_MEMBER_HOLDER` | Authenticate the request and consent revision, check issuer trust and historical and current standing independently, and bind one immutable deposit to the consent. Keep the private opening inside the holder's trust boundary. |

All three services must be independently authorized. The runtime validates the approval and consent digests on the reservation. A fresh observation may advance the read window while preserving both decisions. The holder checks the same consent again at verification and deposit. The member’s in-Worker `internal.holder.organization` operation requires a current `vault:credential.received:*` grant, an active audit writer and a positive deposit claim. A throttle returns control to the ceremony so a fresh check precedes the next attempt. The holder reads back and compares the saved bytes. The organization cannot open the member’s copy. Generic tools and steward listings cannot read it or enumerate its key. Only the person's own inventory can show the stored notice.

For the optional private Home build follow [the private routing runbook](../docs/runbooks/private-home-routing.md). Existing Home builds preserve automatic estate issuance. In the trial a user can still explicitly request the earlier estate credentials. The membership badge reports **Stored** from the private inventory. It makes no live verification claim.

### Private service wiring

The implementation lives in `apps/agent-runtime/src/organization-member-worker.ts`. It is a separate module with no HTTP listener. No production deployment manifest enables it. Keep each named entrypoint available only to its intended caller.

| Caller | Private binding | Responsibility |
| --- | --- | --- |
| Home | `MembershipAuthority` | Reconcile the church request and current mandate, independently verify subject control and reserve the exact approval. See [authority](470-membership-authority.md). |
| Home | `MembershipHolder` | Authenticate the holder decision, check the same situation and authorize one exact deposit. See [consent](470-membership-consent.md). |
| Home | `MembershipSigner` | Sign or reconcile one reserved order. See [signing](470-membership-signing.md). |
| Authorized decision and clock operators | `MembershipMaintenance` | Arm the approved schedule before enrollment and fence withdrawals before acknowledging cancellation. Never give this binding to Home. |

The Worker uses four SQLite Durable Object namespaces. Bind `APPROVALS`, `DECISIONS`, `SIGNATURES` and `SCHEDULE` to `MembershipApprovalDO`, `MembershipDecisionDO`, `MembershipSigningDO` and `MembershipClockDO` respectively. These objects are private to the service. A separate deployment per church and agreement keeps the clock and observer pins together. Preserve the original approval and signing ledgers when configuration changes. Keep earlier publication obligations alive.

| Protected source | Production connection required |
| --- | --- |
| `CHURCH_READS` | Authenticated, uncached organization vault and situation reads, decision and acceptance, independent mandate and control evidence, approved account reader |
| `HOLDER_READS`, `HOLDER_OBSERVER` | Owner-authorized decision, independent membership and account evidence, bulk standing history and trust pins |
| `SIGNER_READS`, `ISSUER_CUSTODY` | Independently derived claims and chain observation, operation-bound signing and durable key-service receipts. No general signing key in Home. |
| `ISSUER_STATION`, `PRIVATE_BATCHES` | Bind the private station in `apps/vault/src/organization-member-station.ts` under issuer authorization and required audit. Supply native status handles, current release for the exact signed item, private batch builder, independent finalized history and idempotent submission. Keep the signed bytes, paths and list positions in encrypted issuer storage. |

Pin `ORGANIZATION_MEMBER_SCHEDULE` to the same approved agreement, first slot, interval, tree depth, publication delay and credential anchor limit. Never expose the test driver, issue simulated authorization or install the local test wrapping key. Require a deployed source of current evidence and a tested recovery plan. Grant withdrawal and delivery are separate decisions. The existing Home harness resumes a pending request on a fresh authorized invocation. The publication alarm does not impersonate a steward, create consent or deliver into an unattended vault.

### Run the comparison locally

Build the Spec 470 checkout including `organization`, `verifiable-credentials`, `chain-state-viem` and their dependencies. Use Node with `node:sqlite`, Forge and Anvil. From the Home repository root run the following command.

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/organization-member- test/credential-issue.test.ts test/credential-request.test.ts --disableConsoleIntercept
pnpm --filter @ap-home/vault exec vitest run test/organization-member-store.test.ts test/organization-member-station.test.ts
```

The ordinary tests use the installed PKH library. The opt-in cases load the built core for the SA comparison, signed private batches, local account contracts and workshop exchange. The path has no effect on Worker builds.

The local church, person, steward and workshop have distinct accounts. An empty slot precedes the first enrollment. The harness loses a reservation acknowledgment, recovers the original signature after a lost custody reply and retries concurrently. A lost publication acknowledgment is reconciled from finalized chain history before delivery. A missing holder grant, throttled write and lost vault acknowledgment each require a new attempt. The encrypted vault, member’s InteractionsDO checks and local audit chain are exercised. The workshop checks a fresh, consented presentation. A stale observer withholds verification until it refreshes the shared head, without any new publication. The original credential survives a church custodian change. Suspension, reinstatement and permanent revocation are enforced.

The test starts after mandate verification. Admission, approval sources, grant transport and the protected device are fixtures. Local disposable accounts execute on Anvil. A fixed test wrapping key protects test storage. SQLite reopens per transaction and the chain advances manually by 30 seconds per publication. A separate Miniflare test loads the actual Worker, calls the private bindings and runs two real alarms four seconds apart against a simulated station. Neither trial measures AP1 or proves network privacy with real users.

### Timing the local trial

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives AP_MEMBERSHIP_TIMINGS=20 \
  pnpm --filter @ap-home/agent-runtime exec vitest run test/organization-member-pilot.test.ts --disableConsoleIntercept
```

On 28 December 2026 the following elapsed times came from 20 sequential trials with fresh accounts. Percentiles use nearest ranks 10 and 19. The total is measured independently. Each run deliberately interrupts the operation, advances chain time, exercises refusals and recovers. These are local recovery measurements. They exclude login, human approval, real custody and network delays and the actual wait for a slot.

| Phase | p50 | p95 |
| --- | ---: | ---: |
| Member request | 7.9 ms | 14.1 ms |
| Approval to queue, including retry | 120.6 ms | 194.1 ms |
| Publication work, including reconciliation | 65.3 ms | 83.6 ms |
| Confirmed publication to verified storage, including retries | 114.6 ms | 176.7 ms |
| **Approval through verified storage** | **303.8 ms** | **448.9 ms** |
| Make first presentation | 6.1 ms | 10.7 ms |
| Verify first presentation | 9.7 ms | 16.1 ms |

A fixed 30-second cadence can consume almost 30 seconds before a transaction even starts. With uniformly distributed arrivals the theoretical median slot wait is 15 seconds and p95 is 28.5 seconds, before finality. The equivalent waits on a four-second clock are 2 and 3.8 seconds. The shorter clock requires 7.5 times as many submissions, including idle periods. It needs its own cost, capacity, finality and privacy trial. Keep Home usable and label the request pending until the holder verifies and saves the credential. Never claim verified status based on a signature alone.

## Reference: smart-agent patterns to port

`smart-agent/apps/org-mcp/src/api/credential.ts` selects the credential definition at offer time. Keep the type and holder request bound through issue. Derive facts from the organization's records, remove the legacy default profile for account requests and require verified authority before signing.
