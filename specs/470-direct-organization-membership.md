# Direct organization issuance in the Home agent runtime

Spec 470 §5.1 · local integration · 28 December 2026

Maya asks Grace Church for proof of her membership. A steward approves issuing it under the church's authority. The church's A2A service runs the existing high-risk `credential.issue` action. The issuing account belongs to Grace Church. The endpoint can move. Harbor Estate may separately certify Grace Church to the workshop without seeing Maya's membership.

## Agreement and authority

### One membership credential by default

For a new membership use `credential.request` with `org` and `credentialType: "OrganizationMember"`. With no `accountProfile` this selects exactly one `ap-account-v1` credential. Derive both DIDs using `did:pkh` before asking for holder consent. Keep the organization, member, profile and chain fixed across approval, signing, retry and delivery. An A2A service or web identity has no effect on the choice.

The member’s agent checks standing, obtains a private holder-authorized request reference through `organizationMemberRequester` and deposits only the scoped request in the organization’s vault under `credential.request:organization:<profile>:<member>`. The configured provider must authenticate the issuer, obtain approval for the exact agreement, bind the holder control proof and store it privately. Reuse an existing pending request on retries. Keep the reference and control proof out of tool replies. Requesting membership evidence grants no authority to issue it.

A steward invokes `credential.issue` with the resolved organization and member addresses and the authenticated `requestDigest` from that request. An omitted profile and explicit `ap-account-v1` resolve identically before the mandate and reservation checks. An explicitly approved `ap-sa-v1` request requires that profile at both steps. A mismatch or absent provider stops the operation. Neither the request nor the delivery may create a parallel credential.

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

Home injects `HarnessDeps.organizationMemberRequester` for private requests and `HarnessDeps.organizationMemberIssuer` for issuance. Production workers leave both absent. Provision protected approval, idempotent signing and private standing, independent holder verification and holder grant storage before wiring it. A provider must reject any method whose proof or status reader it lacks. Home's package pins support PKH. SA, undeployed-holder verification and private batch readers require the corresponding approved provider. No HTTP route, new credential grant, registry announcement or estate endorsement is implied by the adapter.

The runtime suite exercises the harness using synthetic accounts. Check repeated delivery, pending publication, source changes, expired approval, issuer substitution, revoked or unread evidence, a grant refusal and both profile selections. Test OpenAC separately with its existing request and issuance suites.

### Run the comparison locally

First build the Spec 470 implementation of `@agenticprimitives/verifiable-credentials` and its dependencies in an isolated checkout. Set `AP_ISSUER_CORE` to that checkout's absolute path. From the Home repository root, run the following command.

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/organization-member-issue.test.ts test/credential-issue.test.ts test/credential-request.test.ts
```

The PKH case imports the published libraries pinned by Home. Setting the variable adds a test that loads the built SA suite directly into the fixture. Both use signed control proofs and issued credentials. The harness invocation begins after mandate verification. Test doubles provide authority and custody observations, challenge storage, issuance history, status and private vault grants. These tests cover the adapter. The full private batch and contract exercises run in the Spec 470 core checkout. The variable has no effect on Worker builds.

## Reference: smart-agent patterns to port

`smart-agent/apps/org-mcp/src/api/credential.ts` selects the credential definition at offer time. Keep the type and holder request bound through issue. Derive facts from the organization's records, remove the legacy default profile for account requests and require verified authority before signing.
