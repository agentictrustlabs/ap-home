# A private church credential in Home

Spec 470 · Home interaction contract · 28 December 2026

Grace Church and Maya have already recorded admission and acceptance. Maya can have an unnamed person agent. The church is a separate organization and issues one account credential by default. Her estate sign-in identifies a Home session. Estate Member, Email Verified, Name Registered, OpenAC and the web presentation inbox keep their existing paths.

## Request and issuance

Maya selects her church by its account on Credentials. A steward chooses the member account on the church's own Credentials page. The organization and person must be distinct. With the configured pilot and matching capability available, these controls hand exactly one typed command to Ask. Send the organization and `credentialType: "OrganizationMember"` for `credential.request`. Add the member for `credential.issue`. Never include credentials, openings, signatures or private request references in the thread. Ask continues to enforce roster checks, the steward's delegation, high-risk review and grant checks. A click or an earlier admission cannot supply a missing decision.

A private service can offer a signed storage decision for the member and an issuance decision for the steward. Authenticate the session, verify present custody, pin the chain, organization, member and agreement, and compare what the person reviewed with the submitted decision. Recompute the typed digest in the browser. A withdrawal, stale decision or changed scope requires review again. Never create a vault grant on this screen.

The member signs storage consent and a response to a fresh issuer challenge. The steward must be available during the 60-second response window. A second attempt may need a fresh challenge. For the steward, Ask creates a new mandate before the private review appears. The browser checks the draft against the mandate it just created. The protected service independently checks the live delegation, steward and exact step. Approval resumes the same signed Ask turn. Cancellation stops that review and leaves any existing delegation unchanged. A signed review cannot replace the high-risk approval or authorize a different action.

## Stored copy and sharing

Listing shows only a stored record. Only on the member's explicit action may the member's own agent read that record through the existing protected vault operation. Verify subject, issuer, scope, validity, historical signature, recognition and current standing again at use. A previous storage decision does not permit sharing. Keep the opening out of page loads, Ask, logs, URLs and directory entries.

For an independent workshop, import a signed, short-lived request on a private channel. Compare the verifier and request with the approved exchange configuration. Show exactly what will leave, why, for whom and for how long. Only after a separate approval sign the holder presentation for that request. The workshop verifies and consumes its own challenge once. The workshop receives no delegation or entitlement. The workshop applies its own admission policy.

The member signs an introduction with a pairing digest obtained independently through a protected session with the workshop. Home exports the signed introduction as a JSON file. It accepts the workshop's canonical signed request or an envelope with just the request and returned channel binding. The holder service checks the signer before opening the selected record for review. The request is restricted to one claim set, workshop admission, zero retention and no onward sharing. A retention promise cannot prevent a recipient from copying a file.

The holder's serialized object tracks up to 32 introductions for five minutes each. It keeps only binding and release digests, deadlines and a pending, approved or spent state. Declining closes the introduction. Approval binds the request and exact credential. The browser signs locally. Home rechecks the signed presentation, credential and current grant and spends the release before returning the opening. A lost reply requires another introduction. The exported JSON contains the signed request, channel binding, presentation and private standing evidence. It is an unencrypted file. Transfer it only over the original private channel and remove local copies afterward. Home never follows a callback from an uploaded request.

## Deployment boundary

This opt-in Home surface is for the deployed PKH profile. It uses the existing account library and a narrow introduction and release compatibility module in `@ap-home/shared/membership-exchange`. It never retries as OpenAC, SA, a counterfactual account, a web credential or an estate credential. The web request inbox remains separate.

- Build Home with `NEXT_PUBLIC_HOME_ROUTING=owner-choice`, `NEXT_PUBLIC_HOME_CREDENTIALS=private` and `NEXT_PUBLIC_HOME_MEMBERSHIP=enabled`. These only affect the browser. The current playbook must offer the action in Ask.
- The runtime uses `POST /session/organization-member` through the Home proxy. It requires the signed origin-bound CSRF token, an allowed origin, a custody-grade Home session and current control of the same account on the configured chain.
- Configure the approved participant cohort, issuer, holder, signing and decision services as described in [private sources](470-membership-sources.md). The decision service must be able to bind each fresh mandate to authenticated Ask evidence. Without this source the steward review stays unavailable.
- For sharing, pin `ORGANIZATION_MEMBER_WORKSHOP` to one distinct deployed verifier's full PKH DID on the same chain. The independent holder observer must check the verifier and holder at the current head as well as the issuer at inclusion. Omitting this setting disables presentation while preserving holder checks.

## Checks

Exercise both roles, the unnamed member case, withheld consent, a missing grant, stale or mismatched evidence, wrong chain or organization, suspension, revocation, and a substituted request. Fail closed when pilot settings, protected sources or verification services are unavailable. Keep this opt-in path separate from the default estate credential screens.

Run the Home browser tests from `apps/home` with `node --test test/organization-member.test.mjs test/credential-badges.test.mjs`. They use disposable decision, mandate and chain evidence and exercise real browser approval, exact Ask arguments, membership checking and file exchange. The route, holder-side negative cases and independent workshop are covered by the agent runtime tests in the [local comparison](470-direct-organization-membership.md#run-the-comparison-locally). These are local checks. They do not exercise live protected sources or real private file transport.

## Reference: smart-agent patterns to port

The smart-agent organization credential API separates the person's request from the issuer's decision. Home keeps that distinction and routes the actions through the existing harness. See [the direct issuance contract](470-direct-organization-membership.md) for the private record and signer boundaries.

## Privately enrolled holder before deployment

Spec 470 §4.3 extension · 28 December 2026

The ordinary Home session checks a deployed account. Keep that check and all deployed-profile wire formats intact. Separately enable an authenticated private client for a person whose account address has been predicted from a pinned factory. A trusted custodian must provide the client's private enrollment, channel to the member's own agent and signing device. No unauthenticated web route, lighter session grade, generic account lookup, signer fallback or new vault grant is permitted.

The holder and every reader independently pin the exact PKH agreement, factory, predicted account, initialization digest, chain and policy. For this private option the holder uses epoch zero. Carry an ERC-6492 wrapper separately from each applicable original signed message. Verify its canonical encoding and exact inner signature. Only the negotiated holder reader may verify it. Retain the deployed issuer, steward, workshop request, standing and historical checks.

Maya reviews the named church and signs consent to release the initial custody and recovery details along with her subject control proof. She makes separate choices before giving the paired workshop the introduction and before releasing the exact credential in a presentation. Bind each decision to the recipient, purpose, agreement, plan and the exact reviewed challenge or disclosure. An ordinary account approval is insufficient. The agent must consume the corresponding approval once. A refusal, unavailable observation, expired question, substituted recipient or changed enrollment withholds release. Retiring the private option does not rewrite an existing credential.

The client may run only in an already authenticated custody environment with access to a verified private enrollment and the member's protected vault. A public Home sign-in does not supply these dependencies. Exercise the client against a local private port, independent proof checks and disposable contracts before any operator rollout.

### Private client integration

Use [PrivateMembershipHolder](../apps/home/src/components/portal/PrivateMembershipHolder.tsx) inside the custodian's private client. It is intentionally separate from the deployed Home page. Provide stable, authenticated session ports and remount the component when that session changes. The private host supplies the enrollment from a protected source, the selected vault record key and a callback that submits the exact command through Ask. It may also supply an unsigned acceptance draft and the protected church enrollment submission callback. The component has no network route of its own.

For another custodian interface, [createPrivateMembershipClient](../apps/home/src/home/private-membership.ts) takes the same enrollment, the holder, issuer and workshop PKH identifiers, the negotiated agreement digest, a clock in seconds, signing and authenticated command ports, and a review callback. Use the following contract.

| Step | Custodian action | What leaves the holder |
| --- | --- | --- |
| Accept membership | Review the exact church, episode, end date and setup disclosure with `signAcceptance(draft)` | The signed acceptance and detached wrapper go to the protected church enrollment source. |
| Request a credential | Review the separate issuer disclosure with `consent()` | The church receives consent and the issuer challenge response with distinct wrappers. Ask receives the organization and credential type. |
| Check the stored copy | Call `check(key)` under the holder's current grant | The holder sees the verified state. The workshop receives nothing. |
| Introduce the agent | Compare the named workshop and private code, then call `introduce(pairingDigest)` | The workshop receives the introduction and wrapper. This file contains no credential. |
| Answer the workshop | Use `present({key,request,channelBinding})` to review the signed question. Use `decline(channelBinding)` to close an unused introduction. | Only approval releases the presentation, detached wrapper, original request, channel binding and private status opening. |

Return the displayed release digest only after an explicit custodian choice. A refusal returns `null`. Acceptance and consent sign the release digest as part of a distinct typed decision. Introduction approval commits to every field of the unsigned introduction including ID, nonce, expiry and private pairing, the two parties, epoch zero and the pinned setup. A fresh introduction on the same pairing cannot reuse that approval. Presentation approval binds the exact request, credential, channel, recipient and setup. The private host transports each file through the original paired session. Both files contain sensitive setup information and must be treated as unencrypted private data.

The private command port supplies the authenticated person to `organizationMemberAction` and carries `profile: "ap-bound-holder-v1"` on every holder command. Keep the existing public session controls and never derive the session owner from a command. See [installation and reader requirements](470-bound-membership.md). A verified deployment or controller change requires an explicit host transition to the deployed signing path. Pin the same effective agreement for existing credentials and start a fresh introduction. A failed wrapped proof cannot select that path.

Run the browser checks above and `pnpm --filter @ap-home/agent-runtime exec vitest run test/organization-member-session.test.ts test/organization-member-http.test.ts`. Chromium covers withheld consent, unmounting mid-review, separate approvals, command handoff and both files. The session tests also exercise the protected decision reader, crossed enrollments, substituted releases, replay, freshness and grant loss. The browser tests use disposable observation and enrollment services. The separate [local comparison](470-direct-organization-membership.md#run-the-comparison-locally) exercises the actual account reader. None of these checks provisions an AP1 custodian service, production enrollment, vault grant or workshop transport.
