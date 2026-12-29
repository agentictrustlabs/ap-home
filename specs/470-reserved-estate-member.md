# Estate Member before account deployment

**Proposal for Spec 470.** Preserve AP1 sign-in and deployed issuance. Add a separate policy for an estate that accepts a person with a reserved account.

## Why v1 stops today

A [reserved session](../apps/home/src/context/session.tsx) proves control of an initial account plan. The [Home route](../apps/home/server/connect/estate-credentials.ts) requires an ordinary bearer session and the [runtime](../apps/agent-runtime/src/index.ts) checks current custody. The [v1 policy](../apps/shared/src/estate-credential-types.ts) pins `custody-now-v1` and `custody-session`. The [issuer host](../apps/vault/src/estate-membership-host.ts) independently checks `isCustodian` or `hasPasskey` at a verified final block. An undeployed account has no code to answer. An ERC-6492 simulation cannot satisfy that rule.

Keep reserved issuance disabled until v2 is ready. Where supported, a person can choose **Review deployment**, confirm deployment and return through ordinary Home to request v1. Never deploy an account to obtain a badge automatically.

## Production integration

1. **Pin a separate policy.** Add `EstateMembership/2` alongside v1 in the shared table and [runtime builders](../apps/agent-runtime/src/estate-credential-types.ts). Give estate acceptance plus reserved-account control a distinct assurance label, definition digest and evidence rule. Retain the estate Connect service’s `did:web` issuer, ES256 Open Badge format and `did:pkh:eip155:3432073:<agent-address>` subject. The sign-in key is never the subject. Verifiers must opt into v2. Sponsorship still requires separate authorization.
2. **Keep login independent.** After Home opens, check the owner’s existing credential and preference. Automate issuance only where policy permits private, transaction-free delivery and any required disclosure has prior consent. Otherwise show **Request Estate Member** and explain who receives the account setup data. Never publish a person-to-estate relationship, register a name or answer another app’s request automatically.
3. **Prove control for issuance.** Bind a single-use issuer challenge to the estate, issuer, purpose, chain, subject, enrollment, initialization digest, policy and definition digests, operation ID and expiry within 300 seconds. Check the live owner session and withdrawal state. Use the enrolled email or Google custodian where permitted. Obtain a fresh passkey or Ethereum signature when required. Never repurpose a login signature.
4. **Verify independently.** Extend [issuer reservation](../apps/vault/src/estate-membership-issuance.ts), approval, evidence and signing. Each service reconstructs the order and checks estate acceptance and the ERC-6492 proof against independently pinned [read-only verification](../apps/agent-runtime/src/private-agent-reader.ts). Require finality, approved factory and initialization, exact derived address and current undeployed state. Stop on deployment, stale evidence or an unreadable chain. Resume the same operation after a lost reply.
5. **Deliver privately.** Verify issuer key, subject, policy and confirmed revocation and suspension lists before displaying **Verified**. Use a separate owner-scoped grant and encrypted v2 record with guarded revisions. Preserve v1’s `credential.membership:home`. Keep proofs and personal data out of public status and logs. Imported copies and profile access confer no membership.
6. **Preserve continuity.** After deployment, require a fresh same-agent custody check for access. Keep v2’s original assurance and check current holder control separately for presentations. Email Verified still requires mailbox evidence. Organization membership requires that organization’s membership decision.

## Release gate

Test all four methods locally with encrypted storage and independent issuer fixtures. Require unchanged subject, no account deployment or public relationship disclosure, one issuance under retries, rejection of altered plans and replay, effective withdrawal and status changes, and usable Home during issuer failure. Regress v1 separately.

Keep v2 off until the estate approves its policy, each service pins it and delivery passes these tests. Existing issuer status publication may require a transaction. If confirmed coverage needs a new transaction, leave automatic issuance pending until an approved publication path is available.
