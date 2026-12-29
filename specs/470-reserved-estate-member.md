# Estate Member before account deployment

**Spec 470 · AP1 development estate · active on AP1 under a time-limited [issuer grant](../estates/ap1-estate.reserved-standing.json).** Home can open independently of credential issuance. No step in this flow may deploy a person's account, change its custodian or publish that person's membership.

## Why the existing issuer stops

A [reserved session](../apps/home/src/context/session.tsx) proves control of an initial account plan. The deployed [Home route](../apps/home/server/connect/estate-credentials.ts) requires an ordinary bearer session. The [original policy](../apps/shared/src/estate-credential-types.ts) pins `custody-now-v1` and `custody-session`. The [issuer host](../apps/vault/src/estate-membership-host.ts) checks `isCustodian` or `hasPasskey` at a verified final block. An undeployed account has no code to answer. An ERC-6492 simulation alone cannot satisfy that rule.

## One Estate Member definition, two evidence policies

The AP1 estate accepts a person who controls an eligible agent. Keep the accredited `urn:ap:EstateMembership` definition, achievement, Connect service `did:web` issuer and ES256 Open Badge format. The subject is `did:pkh:eip155:3432073:<agent-address>` for the planned account. A MetaMask address or passkey controls that account. Neither becomes the subject. The estate issues a single credential under the applicable policy. Signing into a church or becoming a church member requires a separate decision by that organization.

| Decision | Deployed account | Reserved account |
| --- | --- | --- |
| Evidence rule | `custody-now-v1` | `reserved-control-v2` |
| Evidence | `custody-session` | `reserved-session` |
| Policy document under `/credentials/` | `EstateMembership/1/policy.json` | `EstateMembership/2/policy.json` on AP1 |
| Custody check | Current account code at a final block | Pinned initial plan and fresh controller proof by read-only simulation |
| Holder storage | Existing `credential.membership:home` record | Encrypted owner copy bound to the private enrollment |

The [runtime policy](../apps/agent-runtime/src/estate-credential-types.ts) uses assurance `estate-reserved-control` and peer verification only. The verifier must explicitly accept the reserved [policy digest](../apps/shared/src/person-access.ts) with the original definition digest. The public policy document is a reference. It neither modifies the existing operator-signed catalog nor establishes trust in an issuer. The public definition and schema remain under `EstateMembership/1/`. Preserve v1 issuance, accreditation, email proof, sponsorship and status mechanisms. Membership supplies no delegation, entitlement, mailbox evidence or public name.

## Issuance and delivery

1. Home opens independently. Today and Credentials use the [person A2A handler](../apps/agent-runtime/src/person-interactions.ts) to check the selected agent. It accepts `member.check`, `member.prepare` and `member.issue` only on that owner's issuing Home. Enrollment reads and writes are internal service calls. An imported credential cannot satisfy this check.
2. If the encrypted copy exists, check that copy. Otherwise a verified email or Google session can request issuance through its enrolled custodian. MetaMask and passkey users choose **Request Estate Member** and sign a fresh request on the same device or account. A failed prompt leaves the person in Home. Never reuse the login signature.
3. The [private gate](../apps/agent-runtime/src/private-agent-member.ts) binds a five-minute challenge to the origin, issuer, estate, chain, subject, method, enrollment and session commitments, initialization digest, nonce, definition, policy and purpose. Its digest determines a unique operation. Require a current owner session and at least five minutes remaining when preparing it. Store the proof encrypted. A second submission of the signature fails. Checking after a lost response resumes the signed operation while fresh. After expiry require fresh proof.
4. The issuer, approver, evidence service and signer independently check the same order and [control evidence](../apps/agent-runtime/src/reserved-evidence.ts). Verify chain finality, factory, exact initial configuration, derived address, controller signature, operation and current undeployed state. Verify the separate issuer permission. Stop on unknown state, expiry, conflicting deployment, missing policy or mismatched pins. Keep the private request outside the badge.
5. The issuer reserves the status slots, signs and confirms delivery under the existing publication rules. The [person agent](../apps/agent-runtime/src/person-estate-member.ts) checks the current issuer key, accreditation, identity, policy, validity, revocation and suspension before saving and on each check. A missing live reading cannot produce a verified result. Show pending when publication is incomplete. A separate approved status publication may cost the estate a transaction.
6. The [Vault](../apps/vault/src/private-agent-storage.ts) binds encrypted proof and holder documents to the exact enrollment. Check that enrollment again after decryption. On deployment, close the reserved session and require fresh same-agent custody for archive access. Preserve the original signed bytes and original assurance. Current holder control is a separate check when presenting. No automatic sharing or v1 conversion occurs.

## Release checks

Use the [AP1 runbook](../docs/runbooks/ap1-private-agent.md#estate-member-before-deployment) for staging, rollback and privacy boundaries. The [release record](../docs/runbooks/ap1-private-agent.md#estate-member-release-on-28-december-2026) lists the tested flows and the grant expiry. A replacement needs a new estate approval and matching service settings. Test all four methods with disposable identities. Require identical subjects on reconnect, no account deployment, no public membership listing, replay refusal, interrupted-request recovery, unavailable status handling, suspension, revocation, archived access and v1 regression coverage. Verify the production chain reader and service configuration separately from fixture tests.
