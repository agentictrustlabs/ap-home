# Private organization membership before a person's account is deployed

This opt-in extension to [Spec 470](470-direct-organization-membership.md) applies to a church's direct PKH membership credential. An agent can already be a member while its account address is reserved. The church, steward, issuer key, request verifier, status signer and grant checks continue to require their usual deployed evidence.

## Negotiate once

The existing pilot remains the deployed profile. For a separate cohort configure `boundHolder` with profile `ap-bound-holder-v1`, base agreement digest and independently approved reader policy digest. Derive the effective agreement from all three and method `pkh`. Keep the individual initialization plan and addresses out of the shared agreement. Require this effective agreement in every signed decision, subject proof, order, credential, status batch and presentation. Accept neither extra wrappers on the direct path nor bare signatures on the bound path.

The private read-only service pins each predicted address and initialization digest from the enrollment source independently of the caller. It enforces approved factory, chain, account code, verifier and simulation policies. The issuer cannot request deployment or a generic contract call. The transport consists of an exact signature, detached canonical ERC-6492 envelope and purpose. The service must authenticate the same signature at custody epoch zero at a fresh accepted head. Accept only `simulated-6492` while undeployed and `unwrapped-1271` after deployment. Refusal, a missing reader, a different agreement or epoch, a stale head and an ambiguous answer fail closed.

## Separate disclosures

1. The church signs the admission as usual. The member's private enrollment process signs acceptance and explicitly approves release of the account initialization to that church. Check the acceptance with purpose `relationship-acceptance`.
2. The holder reviews a consent draft and one-use issuer challenge. The protected holder service independently checks its own enrollment and a separate issuer release digest. Bind that digest to the signed consent and verify it as `credential-consent`. Keep the receipt with the private decision. Store the approved challenge and signed decision as `{envelope, challenge}` in the private consent source. On each active read reconstruct the signed release from the approved review. This historic challenge documents what the member shared. Only a fresh challenge can prove current control. A signed withdrawal may reference its earlier receipt and never grants a new disclosure. Each wrapped signature has its own envelope, including the proof over the issuer's challenge.
3. Verify the original `ApSubjectControlV1` bytes and their detached proof under `credential-subject` at consent, Home and reservation. Before consuming the nonce re-read the same challenge, statement and envelope under current grants. The protected holder reader must independently confirm that the current signed consent covers this exact base membership, request, consent digest and challenge digest. Compare those four commitments before handing control to Home and again at reservation. Even another valid challenge from the same issuer for the same request must fail. The issuer receives only a yes or no result. A change or outage never falls back to the deployed reader.
4. Issuance and deposit retain all current grant, membership, status, issuer and audit checks. The wrapper never enters the VC, delivery queue, public status data or member credential record. The workshop receives a separate release for presentation. An issuer disclosure cannot authorize a workshop disclosure.

Exercise the real Layer 0 reader over disposable accounts, including the transition through deployment. Unit tests must also reject swapped signatures and purposes, crossed agreements, missing disclosure, unrelated recipients and invalid observations. Do not activate a pilot without protected per-account pins, independently approved service bindings and verified recovery.

## Private installation

The offline plan requires a separate `services.boundHolders` entry for each of `home`, `issuer`, `church`, `holder`, `signer` and `decisions` when this extension is selected. All six bindings expose the approved policy digest and a scoped `readBoundHolderSignature`. Only Home and the protected decisions service need the private `enrollment` lookup for disclosure review. Keep these services isolated from each other and from the decision records, custody and signing services. A plan contains only binding names and confers no deployment approval. The direct profile omits the new services entirely.

## Verification and limits

Run the signed decision test against a built Spec 470 core checkout with its local contracts and Anvil installed.

```sh
AP_ISSUER_CORE=/absolute/path/to/agenticprimitives pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/organization-member-decisions.test.ts test/organization-member-authority.test.ts \
  test/organization-member-custody.test.ts
```

The application tests use a private record fixture and a disposable local chain. A passkey signs the member’s acceptance, consent and subject challenge. The test checks that verification leaves the predicted account undeployed, then explicitly deploys it in the harness and checks the same acceptance and consent under ERC-1271. Two valid signatures for the same request cannot substitute for one another’s challenges. A renewal of consent requires its own receipt. A signed withdrawal remains a denial.

The installed credential library supplies the closed proof codec and typed digest. Its current Home pin predates the detached envelope option, so the [Home bridge](../apps/agent-runtime/src/organization-member-bound.ts) hands the exact signed digest and detached proof to the independently pinned core reader. The local trial exercises that reader directly. Production still requires the approved private reader services, grants, operator evidence and recovery test. No live agent is enabled by this change.

## Publication can outlive a head observation

The batch clock can be slower than the maximum age of a chain observation. A 30-second slot can follow a 15-second evidence window. At sealing, the private station must authenticate the exact signed artifact and obtain a fresh publication decision for the order it previously stored. Bind only the station to the issuer's `MembershipPublicationCheck.currentPublication(order)`. It returns a boolean. Keep full orders off the queue, in the protected source.

Check the original reservation and binding, re-read the roster, admission and acceptance, approval, consent, request and mandate, then confirm the same reservation still stands. Only the observation window can change. Withhold on uncertain or changed evidence, withdrawal, expiry or a missing receipt. This read can neither create a reservation nor extend a signature, approve a delivery, or issue a credential. An earlier successful answer cannot be cached for another slot. Apply the existing per-artifact check separately. Automatic delivery still requires its distinct two-party opt-in.

The disposable trial exercises one private enrollment. After deployment and recovery it explicitly provisions a new direct session for that one holder. Preserve the original effective agreement when switching to direct proofs. Verify deployment and current control independently for each participant before switching that participant. Keep other participants on their existing policy.
