# Faithnet Town and Estate AIMS assessment

At 14:29 UTC on December 4, 2026, Faithnet Estate demonstrated **6 of 17 requirements** in the Agentic Primitives profile of AIMS draft 01. Eight conditions still block a conformance claim. The receiving door supplied the evidence that cleared the HTTP message-signature blocker. Faithnet Town passed **14 signed-card checks**, including four refusal cases, under its own identity. The operator signed nine Estate gate reports and one Town gate report. The registry agent's signature on the Estate statement remains outstanding. [Estate statement](statement.json) · [Signed Estate reports](estate.json) · [Signed Town report](town.json) · [AIMS profile](https://github.com/agentictrustlabs/agenticprimitives/blob/audit-aims-closure/specs/450-aims-alignment-profile.md)

## What runs in Faithnet

| Boundary | Deployment and evidence |
| --- | --- |
| Town | The released card matched the declared origin, chain, Smart Agent, authorized signing key and digest. ERC-1271 verified the account binding. The verifier checked the finite validity window. [Town report](town.json) |
| Estate | Native vault MCP at `/mcp/v2` advertises Agentic Primitives delegation, invocation proofs and ERC-1271. A protected tool refused an unsigned request. Home MCP separately returned an OAuth protected-resource challenge and advertised S256 and scoped access. The dedicated runtime is `8c8c1de8-183e-4f87-8b60-4428db0d9690`. [Native and connector checks](8aee3e7ddd5df16f316805159053242511c8774a3a72a8a4261be6b59c825a72.txt) |
| Federation | Faithnet's receiving Worker is `fc4bc845-4a65-410a-b01e-602498e50f90`. Ten strict RFC 9421 cases passed, including seven refusals. The door publishes a WIMSE identifier for its registered governance account. An optional verifier binds an issuer-signed workload token to the caller's HTTP signing key. Live workload token issuance still needs a trusted issuer and key. [Door checks](6b5423e024b50923c7437e486dbd3463616689efbeb1453d80df86ca9dd4dc8a.txt) · [Federation implementation](https://github.com/agentictrustlabs/ap-federation/pull/23) |
| Workspace | Cloudflare's active deployments and source maps supplied the pilot source and manifests. A2A version `ccc885de-403c-495b-9a6f-1b5fbd36826d` and private MCP version `45262eef-6a75-48d7-b50f-91d6916175db` use the pilot's existing service binding, KV and D1. The browser signs in at Home. MCP checks the native service delegation with Faithchain on each call. A high-impact action requires a one-use steward signature bound to the actual workspace, grant, tool, arguments, decision case and playbook revision. [Pilot source and manifests](https://github.com/agentictrustlabs/create-ap-workspace/tree/deploy/faithnet-ws-pilot) · [Generator changes](https://github.com/agentictrustlabs/create-ap-workspace/pull/4) |

The Estate statement subject is its registry agent, `eip155:34348:0xB3a7038efc6c4ED12cF9C633a59A215Ca0F82A2e`. Federation publishes the identifier of a different registered role, the Faithnet governance account `0x1ee254011bab5e1fcf3cdb015c9d55212f562b0c`. The Town card and workspace pilot each identify their own Smart Agent.

## Requirement coverage

| Row | Result and evidence | Coverage still required |
| --- | --- | --- |
| M1 · Unique identity | **Demonstrated.** A resident could read its own record. Other-account and anonymous requests were refused. | Verify the remaining ingress and resource paths. |
| M2 · One workload identifier | The live federation door publishes the deterministic identifier for its governance account. | Show one identifier for each in-scope workload through issuance, presentation and resolution. |
| M3 · Credential bound to identifier | Town account binding passed live. The federation Worker verified signed workload-token fixtures against holder keys. | Issue through a trusted workload key and verify a live presentation independently. |
| M4 · Expiry | The Town binding window, pilot service grant and connector expiry checks have evidence. | Cover other credential classes, long-lived grants, refresh and legacy records. |
| M5 · Credential isolation | **Demonstrated.** The public credential-handling check passed. | Extend coverage across brokers, model input, tool failures and remediation. |
| M6 · Relay and replay | The federation door rejected replays. The isolated workspace refused repeated high-impact approvals. | Signed, estate-scoped evidence for durable operation retries and resumed runs. |
| M7 · Subject at the protected resource | Native delegation and optional OAuth discovery passed. The pilot denied a signed-in nonmember. | An authorized pilot member and delegated subject must complete a protected call. Verify audience and subject through each resource. |
| M8 · Confirmation bound to grant | Isolated Workers accepted the exact signed action and rejected changed arguments and reuse. | Exercise a disposable high-impact operation with a live steward and record the resulting decision and effect. |
| M9 · Verified approval | A local decision case alone was refused. MCP verified the steward signature at the resource. | Demonstrate the real steward's signing ceremony on the deployed path. |
| M10 · Minimum disclosure | Federation has pairwise subject and predicate mechanisms. | Exercise them with an authorized Faithnet participant and record the fields disclosed to each party. |
| M11 · Reconstructable execution | **Demonstrated.** A live A2A trace named the entry point, planner and model, with 16 measurements. | Correlate the Home, workspace A2A and private MCP decisions for the same live task. |
| M12 · Revocation | The real manager accepted a disposable grant. Its deployed bytecode refused that grant after revocation in an isolated EVM. An isolated warm Worker also refused the next use. | A disposable deployed grant, real revocation or downgrade, timed refusal and remediation evidence. |
| M13 · Invalidate stale authority | The workspace re-reads role and service authority. The local warm-Worker case passed. | Deliver a verified risk or revocation signal and prove invalidation of cached observations, paused work and derived credentials. |
| M14 · Durable decisions | **Demonstrated.** The Estate runtime reported required audit writes and chain head 1266. Workspace MCP writes decisions and outcomes to D1. | Extend durable remediation and audit-sink failure coverage through the workspace and broker. |
| M15 · Tamper evidence and retention | **Demonstrated.** The vault reported archive retention. The signed operator evidence bundle was read back from R2. | Verify workspace event retention and restoration through the Estate audit chain. |
| M16 · Required audit fields | **Demonstrated.** All 50 sampled vault events included posture, 34 included an authority observation. | Verify all seven fields and the remediation cause for each relevant event class. |
| M17 · Protocol security | The shared registry change pins thirteen targets, including the COAZ framework and its separate MCP binding. | Adopt the package in Faithnet and exercise each operational adapter with a real counterparty. [Shared change](https://github.com/agentictrustlabs/agenticprimitives/pull/763) |

## Adapter census and remaining work

The signed release census checked every digest in Faithnet's six pinned playbooks and found **60 distinct capabilities missing an adapter declaration**. The candidate corpus has a declaration for **all 60**. The source comparison matched each capability to its original tool shape and source contract. This included recovery of the church-home preference write. All 349 candidate probes passed strict validation, including 83 with actions. At 14:36 UTC all six live corpus responses verified and matched the released digests. Every published definition still contained missing declarations. The read-only rollout check correctly returned a failure. [Published definitions check](published-adapters.json) Rollout requires canonical compilation, review of the new digests, compatibility checks for existing assignments and a targeted Faithnet runtime update. [Signed census output](c87d660a1dee5d90b60b9b7f62cab42a7a3bfe7b4a0885398245978beb3c156a.txt) · [Source comparison](candidate-source-coverage.json) · [Corpus changes](https://github.com/agentictrustlabs/skills/pull/63)

The pilot's existing grant verified on Faithchain. Its web page and agent card responded, anonymous access returned 401, and a signed-in nonmember received 403. All 27 isolated route checks passed, including six comparisons of A2A task IDs with D1 decisions and outcomes. A read-only aggregate query on the deployed pilot found zero tool events and zero consumed approvals in its new D1 tables at 14:36 UTC. A live positive read requires a pilot member. A live effect or revocation exercise needs a disposable resource and grant. The deployed pilot's only high-impact tool clears its notes. The recorded revocation rehearsal used the deployed manager's bytecode with isolated write state. [Deployment and rehearsal](https://github.com/agentictrustlabs/create-ap-workspace/blob/deploy/faithnet-ws-pilot/README.md)

The other production dependencies are a workload issuer with a restricted key, AuthZEN/COAZ decisions bound to native mandates, an outbound OAuth exchange scoped to a counterparty, and a Shared Signals receiver connected to actual cache, pending-run and credential invalidation. The eight remaining claim blockers are development-persona signing, weak governance, operational keys, raw-digest signing, an independently unaudited contract generation, preview durable resume, missing adapters in the deployed playbooks and undemonstrated requirements. The scope is Faithnet Town and Faithnet Estate. Hopenet retains its existing single signer.

## Evidence and reproduction

The private R2 object in `faithnet-runtime-audit-archive` is `aims-evidence/sha256/ffc4cf98ea152cd8c49e1d609ef7de77d2c5e603cb4103f6fa6a9d7bf8e23200.json`. Read-back matched the original bytes. It contains the signed envelopes and their exact gate outputs. The source comparison is supplementary. Gate evidence has a seven-day acceptance window.

To check for published replacements, run `pnpm exec tsx scripts/check-faithnet-published-adapters.mts`. It succeeds once every published definition verifies and includes all required declarations. A changed digest still needs review against the existing assignments.

Run the signed assessment from a clean ap-home checkout at `90ec799a` with a new output directory, the registered operator key and clean checkouts of ap-town `26a7415` and ap-federation `43b6217`. The census also reads the released ap-home commit `24a3db94` from Git history.

```sh
pnpm exec tsx scripts/run-faithnet-aims.mts docs/aims/faithnet-next /path/to/ap-town /path/to/ap-federation
pnpm exec tsx scripts/archive-faithnet-aims.mts docs/aims/faithnet-next
```
