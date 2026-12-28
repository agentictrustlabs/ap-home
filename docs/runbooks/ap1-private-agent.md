# AP1 private sign-in pilot

AP1 development estate · 28 December 2026 · [Spec 470 release scope](../../specs/470-ap1-private-agent-release.md)

## What a person can try

1. Start at [AP1 Home](https://ap1.agenticprimitives.net/) in a fresh browser profile. Select **Continue with email**. Use an address with no existing Home. A new browser profile alone cannot make an existing account new.
2. Submit the code. The browser should show **Reserved account**, the agent address and elapsed time. The restricted cookie expires after 15 minutes. Signing in again with the same method should open the same address. The ordinary sign-in page offers email. The [private page](https://ap1.agenticprimitives.net/private-agent) also offers passkey and SIWE. A new method can create a different agent.
3. In a different browser profile, sign in as a second private agent. Copy its agent address privately to the first person. From the email session, enter the display name and recipient, review them and choose **Approve one read**. Only the first agent can withdraw this grant. A display name is a field supplied by its owner.
4. Send the owner address and grant ID privately to the recipient. Use **Read display name once**. A second read must fail. Repeat with a fresh grant and choose **Withdraw grant** before the recipient reads. The recipient must get no display name.
5. To stay undeployed, sign out. **Set up full Home** requires a fresh same-agent proof and explicit deployment approval. Deployment is permanent and can incur fees. Custody changes, ordinary Home entitlements, estate credential issuance and public name registration use their existing checks.

## Release boundaries

The private session can read its own summary, sign out and exercise the scoped display-name grant. Only an email owner can issue one. A passkey or SIWE agent can receive one. A session conveys no general delegation, signing or vault access. The gate stores signed grants and enrollment records encrypted in the estate vault. Private sign-in alone does not issue credentials. The separate [public Home routing policy](private-home-routing.md) still governs ordinary Home publication.

The gate asks the runtime for a verified town checkpoint. Every account proof runs on pinned chain state through a read-only simulation. If the node advances while seals are checked, the runtime can wait for a newer verified checkpoint and repeat all checks once. A stale or conflicting observation, denied signature or missing service withholds the operation. No operator should submit a transaction as a retry. Only the initial account configuration can be used before deployment.

## Operating the pilot

Deploy the AP1 vault and runtime before the private service in `apps/agent-runtime/wrangler.private-agent.toml`. Keep that service unaddressable over HTTP. It has two named service bindings and a SQLite Durable Object. Use the AP1 release declaration and mailbox receipt settings when building Home. Verify the existing services, estate build inputs, issuer and account configuration before promoting the build. Check the deployed Home’s `/connect/private-agent` for the enablement flag and exercise real sign-in separately.

For a repair, preserve the private ledger, enrollment digests, grant withdrawals, vault objects and key references. Keep the Home binding and required flag together. Rolling Home back to a pre-pilot build after enrollment could send a reserved agent through automatic deployment. Use a gate-aware build and keep sign-in unavailable on an uncertain state until verified. Never copy session cookies, email codes, person identifiers or credential bodies into release records.

## Live verification on 28 December 2026

| AP1 service | Active version |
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
