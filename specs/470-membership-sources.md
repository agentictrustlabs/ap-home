# Signed decisions for direct organization membership

This implements the private source boundary in [Spec 470](470-direct-organization-membership.md). The church admits Maya. Maya accepts. Maya can consent to receive a credential and a steward can approve its issuance under an independently verified church delegation. A workshop sees none of those private decisions. The resulting credential and a presentation grant no authority.

## Four signed decisions

Use one purpose per signature and check it against the expected account at a fresh finalized head. Bind the approved chain, signer, custody epoch, agreement, scope and exact decision digest. Require a current valid pilot, a pinned cohort and an active membership epoch. Read the latest records from an authenticated owner service with its own grants for each use. Reject missing, stale, ambiguous or mismatched evidence. Never accept a browser's account, role or positive verification result as evidence.

* The church signs admission for the exact church, member, epoch, admission time and end time. The person signs acceptance over the same facts and the church decision reference. Compute references from the signed message digests. A roster note is only a consistency check.
* The person's consent covers the request, current situation digest, revision, policy, definition, validity and any delivery choice. A withdrawal must reach the existing revision barrier. The issuer creates a separate single-use challenge. Require the person's proof of control over that exact challenge before storing consent.
* The steward signs the complete issuance approval, including the situation, credential lifetime, control proof digest, request and mandate reference. Check the current mandate and its revocation separately, including before returning a private draft. A signature or a roster entry cannot create a mandate.

The member's scope is the canonical account membership scope. The steward's scope adds the steward, admission time, mandate and request. For each decision use EIP-712 domain `HomeOrganizationMember`, version `1`, the pinned chain and the signing account as verifying contract. The message `MembershipDecisionV1` contains purpose, scope digest, agreement digest, canonical decision digest and custody epoch. These decision signatures are internal evidence. Keep the credential's existing proof format.

### Optional holder enrollment before deployment

The [bound PKH profile](470-bound-membership.md) uses `BoundMembershipDecisionV1` for acceptance and consent. It adds an explicit `releaseDigest` to the signed fields. The member independently approves disclosing the initialization data to the church for each purpose. The church and steward continue to sign `MembershipDecisionV1`. Both paths preserve the credential format.

The private `HOLDER_READS.confirmControl(scopeDigest, requestDigest, consentDigest, challengeDigest)` operation returns only a boolean. The scope is the member’s base scope. Each call authenticates a fresh read of the private signed receipt and compares its active consent and original challenge to the supplied commitments. The issuer checks this before disclosing a subject response to Home and again inside its reservation procedure. Swapping in a second genuine challenge from the same church must fail. No calling service needs the member’s private receipt.

## Private services and operation

Bind the church, holder, signer and interactive decision entrypoints separately. Expose no public Worker route. The signed decision service returns only matching, live material to Home. On submit it compares a fresh draft, checks the signature and applicable subject proof, and requires an atomic write of the exact decision against the original draft under the owner's grant. A challenge cannot be replaced by the submitter. Store decisions only in the protected source and never in a cache, generic tool, audit payload or operational index. Keep the raw sources, historical issuer evidence, custody device and grant checks separate. Require a separately pinned chain reader in each trust boundary.

The local test must exercise real account signatures, cross-role substitution, changed decision bytes, consent withdrawal, expired evidence, changed challenge and missing or revoked mandate. A locally tested adapter does not enable AP1. Operator activation requires the approved issuer and member private sources, their grants, a verified chain and a completed private publication and recovery trial.

## Private custody release

The steward's mandate and release of an issuer key are distinct. The latter requires a separate church issuance standing wire for one credential definition and policy, one organization account key, one audience and the rule `organization-membership-v1`. Require a child mandate for the digest of the exact unsigned credential. Check the standing grant, the child and revocation at a pinned verified head and claim the child once for this operation. No estate wire or other evidence rule qualifies.

Before asking for a signature, reconstruct the body from the current reservation, the protected allocation and the grant's custody epoch. Pin all three random identifiers to the approved credential. Check the signed decisions, lifetime, typed data, operation and digest. The protected device accepts this typed operation only and must preserve an immutable operation receipt across failures. Enforce its deadline and current grant at the device. Recheck after signing and before releasing a recovered signature. A failed read can never become an absent operation.

## Bind the actual Ask mandate

The grant ceremony gives the harness a mandate and assigns a fresh salt. A review drafted earlier cannot predict that digest. After minting, bind the signed wire over the authenticated steward session before returning the review. The private mandate service checks the church issuer, configured harness delegate, intended capability, plan and intent bindings, verified chain head, signature and revocation. The protected Ask evidence source must independently match the active steward, member and request to the pending step before admitting that association. A mandate alone cannot identify the steward. On every consequential read verify the same signed wire and require current scoped evidence from the harness, including its high-risk approval and canonical use ledger. Leave execution and single-use enforcement with Ask.

## Preparing a private installation

From the repository root, run the offline check with the protected installation document on standard input. It emits a review plan for seven new private services and the additional Home bindings. It performs no deployment, grant creation, signing or network requests. Use an isolated test station first. Preserve existing Durable Object migrations when updating an installation.

```sh
pnpm --filter @ap-home/agent-runtime exec tsx scripts/organization-member-preflight.mts < "$PRIVATE_INSTALLATION"
```

The input is a single JSON object. The [plan schema](../apps/agent-runtime/src/organization-member-plan.ts) and [executable fixture](../apps/agent-runtime/test/organization-member-custody.test.ts) define all required fields. Keep real values out of source control and logs.

| Field | Operator input |
| --- | --- |
| `prefix` and `automaticDelivery` | Unique private service prefix and explicit boolean. Enable delivery on both participating Workers only after the two opt-in decisions and recovery tests. |
| `pilot` and `schedule` | The exact pilot and schedule in the [direct pilot specification](470-direct-organization-membership.md). The credential delay budget must cover an interval plus the allowed anchoring delay. |
| `sources` | One configuration per role, `church`, `holder`, `signer` and `decisions`. Each has type `ap.organization-member-source.v1`, its role, the canonical `accountDigest(pilot)` as `pilotDigest`, chain ID, genesis hash, town epoch and approved account code hashes and implementations. |
| `grant` | [Church key release](../apps/agent-runtime/src/organization-member-custody.ts) with the standing delegation, issuer key identifier, release actor, distinct approver, chain and enforcer pins, validator, approved hash registry, custody epoch, audience and tenant. |
| `ask` | [Ask verification](../apps/agent-runtime/src/organization-member-mandate.ts) with the harness actor, chain, tenant, enforcers and validator. |
| `services` | Distinct private names for `home`, `finality`, `evidence`, `approver`, `device`, `allocation`, `station`, `batches` and `observer`. Under `records`, name four narrowly granted source services for the four roles. Only a bound pilot also supplies `services.boundHolders` with separate `home`, `issuer`, `decisions`, `holder`, `church` and `signer` reader bindings. |

The plan deliberately omits secret values. Install `ORGANIZATION_MEMBER_PILOT` in each participating service and Home. Use `ORGANIZATION_MEMBER_SOURCE` on each role service, `ORGANIZATION_MEMBER_ASK` on the mandate verifier, `ORGANIZATION_MEMBER_GRANT` on custody and `ORGANIZATION_MEMBER_SCHEDULE` on the issuer. Give each chain reader its own protected `RPC_URL` and verified head service. Keep maintenance isolated. Never give the Home session a binding to the key device, withdrawal controls or clock.

### What still requires operator integration

* A bound cohort requires independently approved, private account enrollments and [pinned reader services](470-bound-membership.md). Only the holder runtime and the private decisions service need enrollment lookup. Keep the generic chain transport and any ability to deploy accounts outside these bindings.

* The [four decision source contracts](../apps/agent-runtime/src/organization-member-decisions.ts) require current private records, signed admission and acceptance, challenge creation, withdrawal barriers and atomic draft comparison at the owner's storage boundary. The Home vault entrypoint supplies only the church's existing request and roster, with its current grant and chained audit.
* The Ask evidence source must verify the steward's current relationship, the actual member and request, and the exact authorized step. The mandate service independently checks wire liveness and binding. The ordinary harness checks and consumes the step.
* The private approver must return the same signed child for a retried operation. The key device must enforce this grant at use, prevent a second signature and answer authenticated receipt queries. Use the issuer's protected allocation reader, storage and publication grants, independent holder observer and finalized batch service.
* A valid plan proves only static consistency. Before enrollment exercise live grant withdrawal, revocation, recovery, lost replies and private batch finality with the intended operator services. The local signed-decision chain test uses disposable accounts. Its private record sources are test fixtures. The custody and mandate tests use the real delegation verifier against a simulated node.
