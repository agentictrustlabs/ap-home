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

### Run the comparison locally

Build the Spec 470 checkout including `organization`, `verifiable-credentials`, `chain-state-viem` and their dependencies. Use Node with `node:sqlite`, Forge and Anvil. From the Home repository root run the following command.

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/organization-member-issue.test.ts test/organization-member-providers.test.ts \
  test/organization-member-holder.test.ts test/organization-member-vault.test.ts \
  test/organization-member-workshop.test.ts test/organization-member-pilot.test.ts \
  test/credential-issue.test.ts test/credential-request.test.ts --disableConsoleIntercept
```

The ordinary tests use the installed PKH library. The opt-in cases load the built core for the SA comparison, signed private batches, local account contracts and workshop exchange. The path has no effect on Worker builds.

In the integrated PKH pilot a local church, person, steward and workshop have distinct accounts. An empty batch precedes the first enrollment. The harness runs both credential actions. It loses the reservation acknowledgment and retries concurrently. A missing holder grant, throttled write and lost vault acknowledgment each require a new attempt. The test checks the encrypted SQLite vault adapter, the member’s actual InteractionsDO access checks and a local audit chain. It then reads the stored bytes through the same protected path for a private introduction, signed workshop request, single-use release and presentation. Independent observers enforce suspension, reinstatement and permanent revocation. Replacing the church custodian preserves the credential. A socket guard permits only the disposable chain.

This is a local integration test. It starts after mandate verification. Admission records, approvals, private service bindings, authorization for the signing key, the session grant and the MCP transport are fixtures. SQLite simulates the reservation store, audit database and vault with a fixed test wrapping key. The batch clock advances manually by 30 seconds per slot. The test reports elapsed work separately from chain time. It does not measure AP1, operate an unattended publisher or prove that a live network observer cannot infer membership.

## Reference: smart-agent patterns to port

`smart-agent/apps/org-mcp/src/api/credential.ts` selects the credential definition at offer time. Keep the type and holder request bound through issue. Derive facts from the organization's records, remove the legacy default profile for account requests and require verified authority before signing.
