# Faithnet Town and Estate · AIMS capability assessment

**December 4, 2026 UTC.** Faithnet Estate's generator marked **6 of 17** rows demonstrated from current operator-signed gate reports. The Town has separate signed evidence for its card and account binding. The Estate still has nine blockers. Its generated statement is unsigned and says `claimable: false`. The draft defines a system model. The 17 row identifiers and the claim criteria come from the Agentic Primitives profile. The downloaded draft matched the SHA-256 pinned in the statement. [IETF draft 01](https://datatracker.ietf.org/doc/draft-ietf-wimse-aims/) · [Project profile](https://github.com/agentictrustlabs/agenticprimitives/blob/910148dbf/specs/450-aims-alignment-profile.md) · [Estate statement](statement.json)

## What is live

| Subject | Deployment or identity | What was checked |
| --- | --- | --- |
| Estate | Faithchain 34348, generation 4. The dedicated runtime Worker is version `8c8c1de8-183e-4f87-8b60-4428db0d9690`, from ap-home `24a3db94`. | The Worker checks an attached MCP bearer's stored expiry before sending an authenticated connector request. Expired, missing and malformed timestamps refused the call in regression tests. All 2,408 runtime tests, workspace type checks and the Worker dry run passed. The existing ten-year maximum for this credential class still exceeds the 90-day profile target. |
| Estate evidence | Registry agent `0xB3a7038efc6c4ED12cF9C633a59A215Ca0F82A2e`. | Six signed gate runs covered admission, public credential handling, intent provenance, audit storage, event posture and OAuth discovery. The OAuth check linked a live 401 challenge to resource and issuer metadata and verified S256 and the advertised read and act scopes. It earns no extra MUST row. [Signed Estate reports](estate.json) |
| Town | Public town agent `0xcfd3119574a5fb2da234b9c16eb2146f9f68d406`. | All 14 card checks passed. The operator-pinned release matched the origin, RPC chain, agent and signed digest. The on-chain account accepted the binding. The verifier rejected the same binding with the clock set before issuance or after expiry. This result applies to this specific credential. [Signed Town report](town.json) · [Town implementation](https://github.com/agentictrustlabs/ap-town/pull/21) |

The operator's local Ed25519 private key is owner-readable only. The registered public key and verifier constrain accepted evidence to named gates on the two Faithnet subjects. The runner records the source revision, time, verdict and SHA-256 of each output. Skips, timeouts, missing success markers and output mismatches cannot establish a demonstrated row. The registry agent has separate authority to sign an estate statement. Run evidence has a seven-day acceptance window. [Runner configuration](../../../scripts/faithnet-gate-runner.json)

## Capability coverage

These are the eight AIMS components in draft §5. Each row gives both the current boundary and the next piece of evidence needed. A public town directory can establish who published a card. The estate or the consuming service must establish what a caller may do.

| Component | Faithnet Estate | Faithnet Town | Remaining acceptance evidence |
| --- | --- | --- | --- |
| Identifiers | The runtime checks a chain-qualified Smart Agent address at admission. | The released card binds the town's account and chain to a known origin. | Present the canonical WIMSE projection at an appropriate publication or authenticated boundary. Verify uniqueness and privacy for unlisted agents. |
| Credentials | Home sessions and scoped grants are present. The runtime enforces the stored connector expiry. | The card key, finite lifetime and on-chain account binding were verified. | Workload-bound credentials with a resolver-confirmed key, proof of possession and tests for rotation, expiry and renewal for each class. |
| Provisioning | The runtime obtains encrypted provider credentials from Workers KV through the key-service envelope. Connector secrets stay on the server. | The public card publishes verification keys. The custody and issuance process is a separate control. | Evidence for typed key purposes, rotation, reattachment, short lifetimes, HSM or KMS custody as applicable, and the absence of reusable raw signing for role keys. |
| Authentication | Worker admission distinguished the owner's account, another account and an anonymous request. The Home MCP Worker advertised discoverable OAuth endpoints. | The card signature and ERC-1271 binding establish the publisher. | Strict, workload-key-bound RFC 9421 verification on applicable doors, replay controls, and revalidation of long-lived sessions and streams. |
| Authorization | The harness evaluates mandates and the Home MCP distinguishes ask and act. The current live discovery check exercised the unauthenticated boundary. | Public directory reads and account discovery convey no authority to perform an estate action. | Demonstrate resource and audience checks, delegated and agent-only grants, per-step decisions, verified user approval, and least-privilege downstream tool calls across every applicable door. |
| Observability and remediation | A live A2A intent produced a PROV trace. Required audit writes, chained storage, retention and sampled posture passed. | HeartbeatDO collects service health. The signed card gate provides publication evidence. | Connect a verified risk or revocation signal to cache invalidation, parked-run rechecks, derived-token disposal and a durable remediation event. Correlate the full request across services. |
| Authentication and authorization policy | The estate declaration, contracts and runtime policy identify the deployment and control authority. | The town configuration names its services and operators. Operator access and a public listing have different permissions. | Verify consistent enforcement across all tool, broker, service-binding and public ingress paths. Resolve deployment governance and operational-key findings. |
| Compliance measurement | The statement generator checks subject-scoped evidence, freshness and retained output digests. | A separate signed report preserves the Town's result under its own subject. | Complete the remaining rows, supply the independent contract audit, and use the registry's statement-signing ceremony when its prerequisites hold. |

## Requirement ledger

“Demonstrated” below is the generated Estate status under the project's current gate mapping. A mapped gate can sample one path. The last column records the coverage still needed for a production-wide assertion.

| Row | Estate evidence | Outstanding coverage |
| --- | --- | --- |
| M1 · Unique identity | **Demonstrated.** Owner read 200, different account 403, anonymous 401. | Repeat on all ingress and resource boundaries. |
| M2 · One workload identifier | Ring 0 has a deterministic WIMSE projection. | Present and verify it on deployed Faithnet agent surfaces. |
| M3 · Bound workload credential | The Town card has a verified key binding. | Compose and independently verify the Estate workload credential and resolver binding. |
| M4 · Finite credential expiry | Connector runtime fix and boundary tests. The Town card verifier exercised both ends of the validity window. | Test all issuers, resource servers, long-lived sessions, refresh paths and old records. |
| M5 · Credentials isolated from models and tools | **Demonstrated.** The live mapped gate checked public refusal responses. Local marker tests cover additional execution boundaries. | Exercise every adapter, including failure and remediation output. |
| M6 · Relay and replay | Durable-run gate passed in the nightly. | Retain a scoped signed run and exercise replay and relay controls on every relevant transport. |
| M7 · Resource servers use the subject | Home MCP authority gate passed in the nightly. | Signed results for subject and audience checks at each protected resource. |
| M8 · Confirmation bound to authority | The confirmation mechanism uses a plan-bound mandate. The nightly Home MCP act test skipped. | Complete the approval ceremony and verify the grant at the resource. |
| M9 · UI alone cannot authorize | Own-voice checks exist in the shared harness. | Live refusal when UI confirmation lacks the principal's verified approval. |
| M10 · Minimum disclosure | Federation has pairwise and predicate mechanisms. | An estate-bound cross-domain test showing exactly what the recipient learned. |
| M11 · Reconstruct execution | **Demonstrated.** One intent linked its entry point, run, planner and model calls, with 16 measurements. | End-to-end reconstruction for other entry points, tools and external effects. |
| M12 · Prompt enforcement | Grant revocation passed in the nightly. | Measure enforcement delay, including an in-flight or parked action, with signed results. |
| M13 · Discard stale authority | Per-step checks and epoch-aware caches are implemented. Legacy bindings remain in use. | Show a previously allowed action refusing after a custody or risk change and through resume. |
| M14 · Decisions and remediation logged | **Demonstrated.** Runtime required writes and audit chain were live. | Enumerate every act and verify remediation and audit-sink failure for each class. |
| M15 · Tamper evidence and retention | **Demonstrated.** The audit head and vault retention gate passed. | Exercise independent verification, archive restoration and monitoring of retention failures. |
| M16 · Seven audit fields | **Demonstrated.** The mapped gate sampled vault posture and observation fields. | Field-level proof for agent, delegated subject when present, resource, action and decision, time and correlation, relevant posture, and remediation cause across event classes. |
| M17 · Referenced protocol security | The shared standards patch pins eight additional sources and checks the security references for twelve targets. | Publish and adopt the patch, then verify each enabled adapter against its pinned protocol. [Shared-package PR](https://github.com/agentictrustlabs/agenticprimitives/pull/763) |

The separate nightly completed 31 passes, 26 failures and 13 skips. It started before this runtime release. Its results give diagnostic context and carry no operator signature from this run. [Nightly results](https://github.com/agentictrustlabs/ap-home/actions/runs/47265922178)

## Cloudflare controls and remaining implementation

| Cloudflare surface | Control in use | Remaining work |
| --- | --- | --- |
| Workers and service bindings | Runtime and Home MCP enforce the relevant public doors. The Town agent uses an internal binding to its infrastructure service. | Inventory every external and internal entry point, then test identity, audience, mandate, expiry and denial at the resource. Service reachability alone grants no user authority. |
| Durable Objects, Workflows and Queues | AuditChainDO tracks the chained audit head. The runtime has session, task and interaction objects, a wake queue and an approval workflow. | On resume, replay and delivery retry, check revocation and current authority before the external effect. Test single execution through competing deliveries. Durable resume is still preview under the profile. |
| KV and key custody | FED_TOKENS holds encrypted bearer records. The Worker checks the stored expiry before using a credential. | Verify renewal and reduced lifetimes. Use authoritative revocation or custody reads for sensitive actions. Record typed key-service policy and isolate workload signing roles. |
| D1 and R2 | Required audit storage, chain state and archive retention were verified. The exact signed gate evidence was also uploaded to Faithnet R2 and read back byte for byte. | Verify restorability and access policy. The existing indefinite R2 lock covers `audit_events/`. The evidence object below is under a separate prefix and has digest and signature protection. [Cloudflare bucket-lock semantics](https://developers.cloudflare.com/r2/buckets/bucket-locks/) |

R2 evidence is in bucket `faithnet-runtime-audit-archive`, object `aims-evidence/sha256/80e904a4348ed07c31627d1d56d6d83e4778c157e273aab35aa6ec18defe64fd.json`. Its SHA-256 is the filename. The archive contains both signed envelopes and the raw outputs they attest. The public verification key is in the separately versioned runner configuration.

**Adapter work.** The profile calls for WIMSE credential issuance and verification, an AuthZEN policy-decision interface for MCP (COAZ, with AARP as an approval design input), narrowly scoped outbound OAuth exchange, and a Shared Signals receiver. Each needs a deployed integration, failure tests and evidence from the counterparty. The playbook loader currently reports missing adapter declarations. A definitive per-offered-act census and refusal at load or admission remain open. Sender-constrained access tokens, transaction tokens and cross-authorization-server identity chaining need a use-case decision for each external integration. The draft gives options for these mechanisms.

**Additional profile controls.** Verify phishing-resistant authentication for production users, short-lived and least-privilege credentials, session expiry during streams, decisions after risk signals, and cross-agent correlation. The profile preserves a principal's signed mandate, derives a workload identifier from the canonical account, and uses a resolver-confirmed workload key binding. Its further enforcement work includes delegation depth, obligations and the observable outcome of each external effect. The proposed on-chain enforcers depend on a later contract generation.

## Application capability inventory

The Home census accounts for all 185 routes and 40 endpoints in its inventory. It reports 33 capability families: 27 shipped, four partial (Developer, Lab, Today, Credentials) and two absent (Build, Presence). It maps 51 of 71 registered gates to Home rows. The census checks repository coverage. It does not exercise each application path in production. [Home census](../../architecture/home-census.json)

The interaction-contract scan found that the treasury's acceptance of a primary payer or payee designation lacked both a corpus contract and an interaction binding. With the proposed contract, the scan passed for all 18 capabilities it enumerates, with two existing interaction waivers. The contract preserves the treasury's own mandate and confirms the designation through a chain read. The scan's scope is the named built-in capabilities it extracts. Runtime-loaded playbooks and dynamic connectors still need a complete adapter census. [Corpus change](https://github.com/agentictrustlabs/skills/pull/62)

## Claim blockers and reproduction

The Estate statement names demo personas, weak governance, operational keys, raw-digest signing policy, the unaudited contract generation, preview resume, missing adapters, the missing default HTTP-signature profile and undemonstrated requirements. Eleven rows have no accepted signed demonstration. Each subject has its own scope; Hopenet's governance is outside this assessment.

For a fresh run, check out the estate source containing this directory and ap-town commit `26a7415ad83b297a4e612f358b289be516ffd4ae`. Install their pinned dependencies. From the clean ap-home checkout, use the operator account holding the dedicated key and choose a new output directory. For example:

```sh
pnpm exec tsx scripts/run-faithnet-aims.mts docs/aims/faithnet-next /path/to/ap-town
pnpm exec tsx scripts/archive-faithnet-aims.mts docs/aims/faithnet-next
```

Only the Faithnet runtime Worker was redeployed for the expiry fix. The previous Faithnet Home and vault deployments remain the applicable versions. The Town enhancement runs in the operator's gate. The tagged ap-home source should be carried forward in the next coordinated master integration.
