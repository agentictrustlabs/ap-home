# AP1 private sign-in pilot

AP1 development estate · 28 December 2026 · [Spec 470 release scope](../../specs/470-ap1-private-agent-release.md)

## What a person can try

1. Start at [AP1 Home](https://ap1.agenticprimitives.net/) and select **Continue with email**. Use a new test email or an existing reserved address. An email already associated with a deployed account still opens its existing Home.
2. Submit the code. Look for **Today** and the regular Home navigation. Unavailable destinations stay gray. Open **Security** to see the address, identifiers and session expiry. The cookie lasts 15 minutes. To use a passkey, choose **More sign-in options**. Use the same method and account each time to return to the same agent.
3. Open **Profile**. Email and Google sign-ins open the editor directly. A passkey or MetaMask may need **Enable** and a signature. Enter your name, save and reload. **Turn off profile access** ends the permission without erasing your details. Return to Profile in that session and verify it stays off until you choose **Enable**. Save a note in **Library**, edit it, then refresh and find it by title in **Search**. Try **Friends**, **Work**, **Memory** and **Playbook**. On a phone, **More** opens the full menu.
4. In **Credentials**, check [Estate Member](#estate-member-before-deployment). You can also keep an existing supported credential for this agent. Review its contents before saving. Imported copies remain marked **Unverified**. Inspecting a presentation request keeps it on the device and sends no presentation.
5. Sign a second private agent into another browser profile. Copy its address privately to the first person. In the email session, open **Grants**, enter the display name and recipient, review them and choose **Approve one read**.
6. Send the owner address and grant ID privately to the recipient. In **Grants**, choose **Read display name once**. A second read must fail. Repeat with a fresh grant and choose **Withdraw grant** before the recipient reads. The recipient must get no display name.
7. Sign out and reconnect. The same records should be present. Deployment is optional. Where supported, **Security** → **Review deployment** requires explicit approval and fresh proof for the same agent. Deployment is permanent and can incur fees. Custody changes, ordinary Home entitlements, estate credential issuance and public name registration keep their existing checks.

## Other sign-in methods

* On [AP1 Home](https://ap1.agenticprimitives.net/), choose **Continue with MetaMask or another wallet**. Select the EOA in the browser extension. If asked, select or add the estate network (chain 3432073). Sign one message for `ap1.agenticprimitives.net`. Stop if asked to send a transaction. Signing in uses the EOA as a custodian of its own Smart Agent. There is no matching by email. Sign out via the identity menu, return with the same account and check the agent address in Security.
* **Continue with Google** is scoped to the direct Home root. It stays disabled until `ap1-estate-home` has the registered client's `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in encrypted Worker settings. The public origin is `https://ap1.agenticprimitives.net`. The callback is `https://ap1.agenticprimitives.net/oidc/google/callback`, derived from the declared Home origin. An explicit server override must match exactly. Keep all secrets out of public build inputs. A fresh GET of `/connect/private-agent` should then return `enabled` and `google` both true. This checks configuration only. Validate the actual Google return separately. A Google subject has its own agent even when the same email is used elsewhere. Deployment through Google and moving Google sign-in to another Home remain unavailable.
* [Spec 470 interface](../../specs/470-home-interface.md) covers the primary Home and service boundaries. The timing tables below describe earlier releases.

## What a private connection leaves behind

A reserved sign-in uses [read-only RPC calls](../../apps/agent-runtime/src/private-agent-reader.ts). The node simulates account creation and signature validation with [`eth_call`](https://ethereum.org/en/developers/docs/apis/json-rpc/#eth_call). The simulated state and events are discarded. The sign-in submits no transaction or user operation, creates no public login record and incurs no account deployment fee. [ERC-6492](https://eips.ethereum.org/EIPS/eip-6492) also allows other verification contexts. Sending the same proof in a real transaction would have different privacy consequences.

| Observer | What can be observed |
| --- | --- |
| Public chain observer | No reserved sign-in, user enrollment or customer list. A later deployment or public action may link the agent to its controller. |
| Estate and Vault | A lasting private enrollment, session and replay records, and custody or access audit events. Vault encrypts the plan and sign-in reference. The service can associate a controller with an agent. Session expiry does not erase enrollment. |
| RPC gateway and upstream node | Agent address, initial account configuration, signature and digest. MetaMask reveals an existing account address. WebAuthn reveals the public key, credential ID digest and assertion, including origin. Email and Google use a derived controller address. Their raw email, verification code, Google subject and ID token stay out of the simulation. Stable identifiers allow correlation. |
| Sign-in providers | The mail service handles the recipient and delivery. Google sees authentication for this client. The browser extension knows the origin and selected account. |

The town gateway's aggregate RPC metrics include time bucket, application, estate, method and outcome. Those counters do not establish the retention policy for HTTP requests, traces, RPC bodies or other providers. Before onboarding sensitive customers, check each operator's logging, redaction, storage access and retention. Keep session cookies, sign-in identifiers, RPC bodies, setup data and proofs out of diagnostics. Never promise anonymous use.

## Estate Member before deployment

**Active on AP1 through the grant expiry on 28 January 2027 at 01:08:27 UTC.** The [reserved policy](../../specs/470-reserved-estate-member.md) applies to AP1 only. Open **Credentials**. Email and Google can request Estate Member through their existing custodian. MetaMask and passkey users are asked for one additional signature by itself right after sign-in, once per session. After declining they can choose **Request Estate Member**. No participant should be asked for a payment or deployment. A failed request leaves Home available. A suspended, revoked or unconfirmed credential must never show as verified.

For renewal or rollback, keep the active deployment available while preparing a replacement. The [issuer generator](../../scripts/estate-oneclick/estate-reserved-standing.mts) checks the public grant file against the estate settings during rebuilds. It cannot approve a replacement.

1. From the AP Home repository, run `pnpm exec tsx --test scripts/plan-reserved-member.test.mts`. Use `pnpm exec tsx scripts/plan-reserved-member.mts --dir /absolute/path/to/new-folder` once per review. Keep the three Worker patches and `approval.json` together outside source control. Each run creates a different digest. The offline plan performs no approval.
2. Compare the current issuer, approver, validity window, chain 3432073, definition, policy, allowed operation and standing grant digest to the plan. The single reserved policy covers all four sign-in methods. Preserve the deployed membership and email grants. Confirm the AP1 gateway, epoch and verified finality service on each verifier. A secret binding's presence alone cannot confirm its contents.
3. Obtain explicit approval for the scoped issuer action. The issuer's self-call to `approveDigest` is a separate public transaction and may incur a network fee. It exposes the issuer and grant digest. It contains no participant, credential or individual login. Wait for a verified final reading. Status publication is a separate estate operation.
4. Save the approved public wire from the approver patch (parse the JSON value of `ISSUANCE_RESERVED_STANDING`) as `estates/ap1-estate.reserved-standing.json`. Under the approved release, put each patch in that Worker's rules file (`apps/agent-runtime/estate-rules/ap1-estate.{signer,approver,authority}.json`; each value is the parsed JSON) and deploy it. Preserve `ISSUANCE_STANDING`, all existing bindings and secrets. Deploy the compatible private gate, Vault, runtime and Home. Keep the private service inaccessible over HTTP. Enable `RESERVED_ESTATE_MEMBER=v2` on AP1 Vault and runtime only after the matching grant and services are confirmed. Verify the AP1 public policy digest at `/credentials/EstateMembership/2/policy.json` against the reviewed pins.
5. Test fresh and returning owners for each method. Confirm identical subject and signed bytes on reconnect, no account deployment, no personal transaction, refusal on replay, current revocation and suspension, and unaffected deployed-member and email issuance. Never put customer identifiers in release notes.
6. To stop new reserved issuance, disable the runtime and Vault switches. This also pauses reserved membership checks in Home. Preserve sealed copies and status publication. With separate approval use the matching issuer revocation from the same plan to withdraw the issuer permission. Revoking a standing grant and revoking an individual credential are separate operations.

## Apps before deployment

The Seed Bible Reader works for an AP1 person whose account is not deployed ([Seed Reader](https://seed-reader.faithnet.io/), **Where is your Home?** → AP1). Home returns to the Reader after sign-in and asks once to let it keep highlights and notes in its own folder here for 7 days. The person can stop it in **Grants**. Two settings go together: `PRIVATE_APPS` on `ap1-estate-private-agent` names the app and its key, and `NEXT_PUBLIC_RESERVED_APPS=1` in [AP1's Home build](../../estates/ap1-estate.home-build.json) offers it. To stop it for everyone at once, remove the app's row from `PRIVATE_APPS` and deploy the gate.

The app asks the person's own agent at the ordinary door (`/harness/ask`) for the ordinary Library steps, and the documents are ordinary Library documents in the person's vault ([Ring 0 spec 472](https://github.com/agentictrustlabs/agenticprimitives/blob/master/specs/472-vault-records-outlive-deployment.md)). Only the permission differs: an undeployed account cannot record a cancellation on chain, so the permission is a row in the person's vault (`app_permissions`), checked in the same statement that opens a document. A stop therefore takes effect on the next request. The gate takes no part after sign-in and approval. The app's steps are the ones `APP_STEPS` lists for its key, and only the Library steps are open before deployment. Release order: the vault's migration `0018_app_permissions.sql`, then the vault, the runtime (binding `APP_VAULT`), the gate, and last the app.

The person is asked once, in one sentence. While that permission has more than a day left, signing in to the app again goes straight through (`/connect/app-access/continue`): the same permission with the same end date. Stopping it under Grants, or its last day, brings the question back. Release the private gate before Home.

## Ask your person agent

Open **Ask** from Today. Ask “What can you help me with?” to see the approved playbook. An owner with no assignment uses Person Steward. A draft in Playbook stays inactive. Each turn stands alone. Only a question and an explicitly attached Library note can supply personal content to the configured Gemini model. Choose a single note and try “Summarize this note.” The answer does not create a record.

Try “Create a task to review the agenda” or “Save a note about Friday’s planning session.” Review the exact proposed item before confirming. The confirmation is single use and expires within five minutes. After an uncertain response, check Work or Library before trying again. An encrypted proposal can remain in Vault after the confirmation has expired. Private Ask cannot send a message, share a credential, grant access or deploy an account.

## What carries over when the smart account is deployed

Deploy the reserved plan for the **same agent address on the same chain**. The deployment creates the account code. It does not change the credential subject or rewrite a signed document. A different address, another chain or a different DID method is a different subject for this purpose. If the address on the approval screen changes, stop and check the enrollment before continuing.

| Item | What happens after deployment |
|---|---|
| Profile saved through the person A2A profile editor | Home can read and edit the same encrypted profile after a fresh custody check and Vault key authorization. |
| An app's documents (Seed Reader highlights, notes, bookmarks, plans) | Nothing happens to them. They are the same Library documents at the same versions. The app's earlier permission ends. Sign in to the app again and give the ordinary permission. |
| Personal notes, tasks, contacts, memories, playbook drafts, earlier profile copies and settings | Sign in again as the same agent and open **Records → Records from before deployment**. The archive supports viewing and downloading. There is no automatic transfer into the editable collections. |
| Imported credential file | The archive preserves the original bytes. **Unverified** describes what that screen has checked. It does not report a failed issuer signature. |
| Issued credential for the same agent | A verifier checks the original issuer proof, subject, allowed policy, validity period and current suspension or revocation information. Deployment alone does not require reissuance. A credential conditional on a current fact may need new evidence. |
| Presenting that credential to another app | Use a fresh challenge. The verifier checks current control of the deployed account. Earlier proof of control does not establish current control after a change of custodian. |
| Session, Ask confirmation and temporary grants | The undeployed path closes. Sign in again and authorize the operations required by the deployed app. A previous approval cannot execute a new request. |

The [local Home integration test](../../apps/agent-runtime/test/private-agent-integration.test.ts) deploys a disposable account and reads back a signed event credential and a confirmed note. The [Vault tests](../../apps/vault/test/private-agent-storage.test.ts) reopen the encrypted profile through a fresh key binding. Separate Layer 0 tests in `packages/chain-state-viem/test/integration/private-batches.test.ts` present the same church membership credential after deployment and passkey rotation. These checks cover specific fixtures. They do not establish eligibility for AP1 Estate Member or universal verifier compatibility.

See [ERC-6492](https://eips.ethereum.org/EIPS/eip-6492) for how a verifier handles deployment and [VC Data Model 2.0](https://www.w3.org/TR/vc-data-model-2.0/#status) for status information.

## Release boundaries

The [personal Home](../../specs/470-agent-home-portal.md) session can manage encrypted [owner records](../../specs/470-private-home-records.md), read its own summary, sign out and exercise the scoped display-name grant. A profile and preferences each have one live record. Each other collection has up to 50 records with a 32 KiB body limit. Personal contacts are private entries and playbooks are drafts. After deployment, the same agent can access the read-only archive in **Records** with a current custody-grade session.

The display-name grant permits a single read for 15 minutes. Only an email owner can issue one. Passkey, Google and SIWE agents can receive one. A session conveys no general delegation, signing or vault access. The gate stores signed grants and enrollment records encrypted in the estate vault. Sign-in and credential issuance are separate operations. Today and Credentials can request Estate Member for a reserved agent. The original issuer path still checks deployed custody. See [the separate enrollment policy](../../specs/470-reserved-estate-member.md). The separate [public Home routing policy](private-home-routing.md) still governs ordinary Home publication.

The gate asks the runtime for a verified town checkpoint. Every account proof runs on pinned chain state through a read-only simulation. If the node advances while seals are checked, the runtime can wait for a newer verified checkpoint and repeat all checks once. A stale or conflicting observation, denied signature or missing service withholds the operation. No operator should submit a transaction as a retry. Only the initial account configuration can be used before deployment.

### Person A2A and Vault

[One Home](../../specs/470-person-a2a-home.md) uses the same Today and Profile pages for both account states. A reserved session keeps the same menu, with unavailable actions disabled. Only sign-in, session summary and sign-out use the connection service for ordinary use. Profile edits travel through the person's Interactions object at `/a2a/interactions/{address}/record.put`. Reads use `record.get`. Vault stores one encrypted `vault:impact-profile` for that address. The person can review or export an earlier private profile. Saving a draft is the only way to copy selected details into the shared record.

For a fresh email or Google sign-in, a direct visit to Home or its Profile page establishes profile access in the background. The grant lasts at most the remainder of the 15-minute session. Signing in again establishes fresh access. An existing session from before this release needs a fresh sign-in or manual enablement. The same applies after an interrupted opening or deliberate withdrawal. Opening a third-party request cannot establish access. The permission covers the two operations for that one record and forbids further delegation. The runtime checks a signed grant using ERC-6492 before deployment. Vault independently checks the grant, account and key binding. A stale revision requires a reload. After deployment, the usual Vault binding and storage permissions apply. The profile stays in place.

Personal collections and the single-read grant use `personal.record` and `personal.grant` on the same Interactions object. Those earlier collections keep their private storage scope and archive. A reserved session cannot authorize applications, issue estate credentials, change custody or register a public name.

## Operating the pilot

On the existing pilot deploy the compatible private service in `apps/agent-runtime/wrangler.private-agent.toml` first. Keep it unaddressable over HTTP. Deploy the runtime with `PERSON_ACCESS` targeting `PersonAccessGate`, then Vault with `PRIVATE_AGENT_ACCOUNT` targeting the runtime's `HomePrivateAgentProof`, then Home. Verify named entrypoints and the existing service bindings at each step. The private service depends on the original account and Vault entrypoints. It has two named service bindings and a SQLite Durable Object. Use the AP1 release declaration and mailbox receipt settings when building Home. Verify the existing services, estate build inputs, issuer and account configuration before promoting the build. Check the deployed Home’s `/connect/private-agent` for the enablement flag and exercise real sign-in separately.

For a repair, preserve the private ledger, enrollment digests, grant withdrawals, vault objects and key references. Keep the Home binding and required flag together. Rolling Home back to a pre-pilot build after enrollment could send a reserved agent through automatic deployment. Use a gate-aware build and keep sign-in unavailable on an uncertain state until verified. Never copy session cookies, email codes, person identifiers or credential bodies into release records.

## Estate Member release on 28 December 2026

AP1 development release `4ffeebc6`. The separate [30-day issuer grant](../../estates/ap1-estate.reserved-standing.json) expires on **28 January 2027 at 01:08:27 UTC**. The estate approved digest `0xd2fc9391cb03331b2abb4dbfbebc0de0773854875f9a1d98f8b21985481ff069` in transaction `0x31402ca10fd493411122cb7436bcf4a976e5ca57597fa52126c270f0cd6e0980` on chain 3432073 at block 11404. The receipt showed one successful sponsored issuer operation, 195,768 gas units and zero value transferred. Registry reads confirmed both grants at custody epoch 1. The original membership and email grant remained unchanged.

| Worker | Active version at verification |
| --- | --- |
| Home | `de107e67-6037-498e-89cb-1541b89c3a25` |
| Person runtime | `428f5920-3b94-4e98-bcb9-db821b59b027` |
| Private gate | `66f2b83d-4779-4b62-86e3-6b6eff3f92e5` |
| Vault | `2e7761ae-37bc-495b-b412-a353ac291510` |
| Issuer approver | `eae016ba-07ca-41c7-90a4-2c17afdc7ee0` |
| Evidence service | `86a2bce6-fe82-41ec-ad17-774c6bccf03c` |
| Issuer signer | `217083eb-160f-4f04-b0f6-50a54aff7e35` |

The [public definition](https://ap1.agenticprimitives.net/credentials/EstateMembership/1/definition.json) and [reserved policy](https://ap1.agenticprimitives.net/credentials/EstateMembership/2/policy.json) matched their pinned digests. Neither GET set a cookie. A request to `/credentials/EstateMembership/2/members` returned 404.

These are individual live Chromium observations with disposable identities. The first column of timings includes the browser sign-in. Issuance starts when the owner requests Estate Member and ends when the verified credential appears. Each successful device run signed twice for sign-in and once for membership. The test verified the issuer DID, ES256 signature and both status lists, compared three downloads across reload and a second login, signed out and confirmed that the agent address remained undeployed. The browser submitted zero transactions.

| Method | First Home | Request to verified | Returning Home |
| --- | ---: | ---: | ---: |
| MetaMask-compatible provider, run 1 | 7.11 s | 28.56 s | 6.35 s |
| MetaMask-compatible provider, run 2 | 8.44 s | 27.97 s | 6.20 s |
| Virtual passkey | 7.98 s | 28.60 s | 5.07 s |

Email used a temporary synthetic mailbox. After an initial delivery timeout, the next code arrived. Home opened 9.35 seconds after code submission. Today received the reserved Estate Member credential automatically. Credentials showed **Verified now** with the same signed bytes and subject. The test initially blocked two unrelated owner reads. A fresh login allowing the profile and credential-list reads opened in 8.58 seconds and returned the stored credential. Both runs checked for absent account code. The temporary routing rule was removed. Disposable test enrollments and credentials remain private on AP1.

An earlier EOA browser attempt received a successful sign-in response but timed out waiting for the session summary. No credential was requested in that attempt. Two subsequent runs passed. These used an injected provider with disposable keys. No customer extension or passkey was used. The Google button, redirect, PKCE and provider login page passed. The test stopped before entering a Google account. The local Google fixture covered credential issuance. Google issuance still needs an interactive provider sign-in for live verification. Follow-up registry reads at block 11416 still showed both issuer grants approved and neither revoked. The live status checks used valid credentials. Actual suspension and revocation transitions were tested locally.

## Person Ask release on 28 December 2026

AP1 development release at `cba8bfab`. Home was built from `fdc5ad18`. The only subsequent change was the local account transition test.

| Worker | Active version at verification |
|---|---|
| Home | `df02cded-6859-4da1-a4df-ffc4c39c756e` |
| Runtime | `4d68c1cf-2b7d-471e-8216-d9b40b062379` |
| Private gate | `8b0c627c-db43-4478-886b-fa9013b3b14f` |
| Vault | `d6b0d32a-edeb-4f7a-b821-baf31f85df92` |

A Chromium test used a disposable EOA with a MetaMask-compatible provider and two real sign-in signatures. Today opened in 10.2 seconds and 5.8 seconds. The address stayed the same with no code on chain. No transaction was submitted. A separate redirect test reached the Google login page with the registered callback and PKCE.

| Live turn | Observed time |
|---|---|
| Identify Person Steward and available actions | 4.2 s |
| Count saved credential copies | 7.8 s |
| Prepare a Work task and confirm it | 6.3 s and 5.7 s |
| Prepare a Library note and confirm it | 5.3 s and 5.7 s |
| Identify the meeting day from the selected note | 7.4 s |
| Answer a general planning question | 5.9 s |

The agent declined a send request. Replaying a confirmation returned HTTP 403. Both records were absent before confirmation, survived sign-out and reauthentication and were removed at the end of the check. The times are single observations. No real account was deployed in this live test.

The app suites passed 3,502 runtime, 582 Vault and 2,079 Home tests. All 27 focused browser and transport checks passed. The Layer 0 account control, private authentication and private batch fixtures passed 27 tests. Four pre-existing repository checks for public links, invitation audit, unknown balances and Home KV allowlist still reported the same findings as the baseline. The development deployment used the owner-requested AP1 override. This release supplies no production readiness claim.

## Automatic profile access on AP1

Release `d094419a` updated Home, the private service and the person runtime. The existing Vault service and Google client settings were retained.

| AP1 service | Active version at verification |
| --- | --- |
| Home | `413680a2-c61f-4984-b17e-45ae1bbe8630` |
| Private service | `8bb9e64b-5ed7-4d9b-bff4-fd18a63065ba` |
| Runtime | `d06a132f-bd62-46cc-84e3-2869926f2747` |
| Vault | `f85e5731-e19e-42bb-9d84-d87d88f3521e` |

Chromium opened Profile through Settings with a synthetic email address. Two fresh sessions saw the same agent, one automatic grant per session and no approval prompt. Settings to visible form took 11.59 and 11.07 seconds. A save persisted through reload and sign-out. After the owner turned off access, a reload left it off. The test verified empty account code and removed the temporary mailbox route. Google reached the provider login page. Tests of its return and automatic opening used a simulated provider.

A separate synthetic wallet session imported a signed test credential through the person's A2A `personal.record` operation, reloaded Credentials, inspected an identical copy marked Unverified and removed it. No issuer trust, proof verification or presentation was exercised by that storage check. The [person Ask scope](../../specs/470-person-ask.md) describes the playbook and actions available for this session.

## Home sign-in release on 28 December 2026

The AP1 development release used commit `b9ca7569`. After installing the two Google OAuth settings as Worker secrets, the other bindings matched the original release. No account deployment or custody change is part of this release.

| AP1 service | Active version at verification |
| --- | --- |
| Home | `93db0cd2-4356-4c33-8e9a-ea6d89354dad` |
| Private service | `8ebda62f-996b-4c21-afed-a4c3b8fe5205` |
| Runtime | `f9329f54-ba46-4d54-bff2-877963a6233d` |
| Vault | `f85e5731-e19e-42bb-9d84-d87d88f3521e` |

* Fresh Chromium sessions showed email, Google and wallet entry on the same screen. An initial request during rollout returned missing chunks. A fresh mobile load subsequently passed all 45 Home and static file checks. A cancelled wallet selection ended before a challenge was requested.
* The direct Google button reached Google's sign-in page. The browser verified the expected client, exact callback, nonce, state and PKCE. No real Google user completed this check. The Google return, active session, profile permission and refusal cases were tested with a simulated identity provider.
* The final Chromium exercise used an injected MetaMask-compatible provider and real signatures from a temporary EOA. The first visit took 8.09 seconds from button to Today, the second 6.14 seconds. Both visits used the same Smart Agent. Each required one SIWE signature. The agent had no deployed code after either visit. These observations exclude human response time and do not measure the MetaMask extension.
* A separate temporary EOA approved profile access. The check confirmed a denied read before approval, successful person A2A write and read through Vault, refused stale write and denied read after withdrawal. The account remained undeployed.

## Person A2A release on 28 December 2026

| AP1 service | Build | Verified active version |
| --- | --- | --- |
| Home | `fa743cef` | `6a7220cf-073a-4592-a1b5-ab7141551b4d` |
| Private agent | `bdb29ef0` | `d48e6464-44ad-4fa6-bdda-a512174a6a02` |
| Person runtime | `1834f134` | `371988a4-f70b-4019-aeaf-f5e3e3b37504` |
| Vault | `1834f134` | `79e4a6ad-3bfa-40a2-9b36-99fb8ec550b0` |

The Home binding now accepts only summary and sign-out as session commands. The separate runtime binding accepts personal operations. For rollback, keep that split and preserve the named bindings. A pre-A2A Home would lose its write path with the current gate. Start a fresh page after a Home release if a browser with an older bundle stops loading routes.

The release checks used synthetic agents. The SIWE client sent a signed approval to the person runtime, saved and read the record, and observed refusal before approval, on a stale save and after withdrawal. Chromium used the ordinary email entry, the same Profile editor and a virtual passkey in a separate browser context. A fresh email sign-in reopened the saved profile. No account deployment was requested. The transition to an ordinary deployed Vault binding was tested locally with simulated chain state.

These are single AP1 observations, in seconds. They include the browser where indicated. Sign-in starts at code submission and excludes email delivery. One temporary mailbox delivery timed out before the successful runs.

| Operation | Seconds |
| --- | ---: |
| Email code to Today, first connection | 9.51 |
| Email code to Today, returning connection | 9.30 |
| Approve and open Profile, returning email agent | 12.51 |
| First email profile save acknowledged | 5.73 |
| SIWE profile save via the Home A2A URL | 6.82 |
| SIWE profile read-back via the Home A2A URL | 5.70 |

On the final release the email agent saved a note and approved one display-name read for the separate passkey agent. The first read succeeded. The second received HTTP 403. Turning off profile access also produced HTTP 403 for subsequent direct profile reads by both agents. Both signed out and chain checks found no deployed code at either account. The temporary test mail route was removed. A browser active during the Home bundle change stalled navigating to Grants. The same flow passed with fresh contexts after rollout.

The final UI reuses the confirmed profile for the header and skips a duplicate status request after explicit approval. Vault verifies the permission on each operation. These checks cover an individual session and do not establish capacity for concurrent onboarding.

## Earlier personal Home release on 28 December 2026

| AP1 service | Version |
| --- | --- |
| Home | `59b3520d-4a0c-4033-a8f4-a1eed79d7bb6` |
| Private agent | `a028a667-c3d8-48bc-b75b-de60ed12640d` |
| Runtime | `cfe02a87-ab5d-40e0-84b1-d4df95125709` |
| Vault | `d7491fbb-5f73-458c-bae9-7c3663996a5f` |

The Vault and private agent releases used `a7856f16`. The initial Home release used `485d5836` (version `54e1ad3b-4b21-4bcf-b9b1-f918717e9c68`). The profile correction at `53a7baee` limits the editor to Display name, Location and About you. The reader retains previous private profiles and backups. The runtime stayed at its existing version. For rollback, restore the previous gate-aware Home first. Preserve the encrypted records and their ledger even when the earlier interface cannot display them.

Chromium opened Today directly from an email code. The times below measure isolated AP1 trials on a synthetic email agent and a different virtual passkey agent. Email timings exclude mail delivery and typing.

| Check | Result |
| --- | --- |
| First code submission to Today | 11.70 s, including 9.54 s to the email verification response |
| Return in a new browser context | 9.10 s and 9.31 s to Today |
| Profile, note and revised note saves | 2.47 s, 2.33 s and 2.51 s |
| Credential copy | A synthetic file stayed unverified. Its text survived storage unchanged. Removal succeeded. |
| One-read grant | Withdrawal took 0.13 s. Reading after withdrawal failed. A second grant returned the field once in 6.48 s and rejected replay. |
| Isolation | A separate passkey agent could neither select the owner nor open the note by ID. The original agent recovered the edited note across sign-ins and deletion survived refresh. |
| Account state | Chain reads confirmed both agents were undeployed after sharing. |

The browser guard initially blocked an empty warm-up POST to `/a2a/custody/ready`. The runtime reads public keys and the block height there. The last return trial included this call. The tests exercised mobile navigation and left deployment unapproved. The archive has automated coverage with simulated deployed state. Real deployment and migration were outside the live trial. Results describe individual requests, without load testing.

## Earlier private sign-in pilot on 28 December 2026

| AP1 service | Pilot version |
| --- | --- |
| Home | `f0c250be-c0d8-4683-9bc0-ca82b2488a57` |
| Private agent | `7f01335a-d314-447b-a560-7fd419524a94` |
| Runtime | `cfe02a87-ab5d-40e0-84b1-d4df95125709` |
| Vault | `cd2baaa3-bed0-44c9-9758-b9b5859191d4` |

Home, private service and vault were built from `28971494`. The runtime at `47f474d4` includes the subsequent transport and block-transition fixes. Each active deployment was checked at 100 percent of traffic. The existing runtime and vault settings were preserved. Home retained the mailbox binding and added the gate and its required flag.

The final exercise used Chromium, a dedicated synthetic email recipient and a virtual passkey in a separate context. Email timings start when the code is submitted and end when the summary and grants are visible. They exclude delivery and typing. The test repeated sign-in on a previously reserved test address. Earlier successful email runs during rollout took 7.6–8.1 seconds. The values below are individual observations.

| Step | Elapsed | Observed result |
| --- | ---: | --- |
| Normal email sign-in | 10.49 s | Private agent opened |
| Sign out, then use the same email again | 9.23 s | Same undeployed address |
| Create a passkey and open the account | 4.73 s | Session restored after reload |
| Issue one-read grant | 6.51 s | Owner withdrew it in 0.12 s |
| Attempt to read after withdrawal | 1.22 s | Refused |
| Approve a second grant | 6.23 s | Same two agents |
| Read, then retry | 6.21 s and 1.04 s | Name returned once, second request refused |
| SIWE proof submission, then reconnect | 6.48 s and 3.40 s | Same undeployed address |

The chain reported no deployed code for either browser agent after the exchange. Nine read-only observations around one block publication returned the expected state. During rollout a shorter wait had intermittently refused requests in that interval. The test did not exercise real deployment, paid operations, a multi-user load test, or ordinary credential issuance. Service costs, shared verification and storage remain. Use the separate full Home flow when those credentials are needed.
