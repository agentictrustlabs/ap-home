# Faithnet Town and Estate · December 5 follow-up

The signed Estate assessment at 00:12 UTC demonstrated 15 of 17 AIMS draft-01 requirements. Town passed 14 of 14 released-card checks. This supplement records new measurements for the two open Estate requirements, M4 and M17. Native Web3 grants are the primary authority. Home MCP also accepts a holder’s OAuth grant. [Signed assessment](../faithnet-boundaries-2026-12-05/README.md) · [Measurements, class inventory and release receipts](observations.json)

## M4 · Credential lifetime

| Boundary | Result |
| --- | --- |
| Faithnet native Runtime and Vault | Alice’s original read returned 200 at each resource. The expired grant returned 401. A fresh scoped grant returned 200 and the original still returned 401. The native manager check used read-only Faithchain calls. |
| Faithnet Home sessions | All eight declared demo accounts received 43,200-second sessions and used them to read their own protected workload identity. |
| Local Home grant builders | Each of the 34 registered builders produced a bound within its declared maximum. The native timestamp evaluator accepted the last permitted second and refused the following second. These builders represent 17 classes. A separate test also covered the org session ladder leaf. |
| Local Home protected resource | A 12-hour Home session and a one-hour relying-app ID token issued through the session-token route each read the related-organizations endpoint immediately before expiry, received 401 at expiry, and succeeded after fresh issuance. The expired credentials continued to receive 401. |
| Local Home MCP issuer and resource | The Worker handlers and SQLite store accepted ordinary access, refresh and connection keys one millisecond before their deadlines and refused them at the deadline. Each could be granted anew. The clock was controlled locally and the test supplied the approved authorization code. |
| Local outbound connector and custody | A disposable AKCS tenant generated and unwrapped the data key. The connector called a fixture MCP peer, refused the expired bearer before a network call and succeeded after reattachment. Cleanup removed the stored credential and the tenant audit chain verified. The tenant used DEV_LOCAL protection. |
| Faithnet outbound connector | The normal attachment reached AKCS and received a denial for data-key-generate. The running Worker lacked the dedicated AKCS_MCP_ENVELOPE_TOKEN binding. A protected outbound read and reattachment remain to be observed on Faithnet. |

Cloudflare reported 100% traffic on Estate runtime version `207424c4-2ab9-4d4a-b00b-56b7fad44bed` and Home MCP version `62b33c7e-943e-4db0-b309-d352048dc5a3` after the grouped deployment. Both version records name the same application commit. The runtime now checks the effective credential deadline immediately before each outbound MCP request. Home MCP expires its stored tokens at the cutoff. [Deployed application source](https://github.com/agentictrustlabs/ap-home/commit/12e6d04c9bbe3c680192a6bd892b19161561f575) · [Additional protected Home route tests](https://github.com/agentictrustlabs/ap-home/commit/1f99ff2382e0f751957b3b0fef7cdd4f35bcea83)

The inventory records all 38 classes, their issuers, consumers, renewal paths, available expiry observations and the reasons for longer lifetimes. Eighteen maxima exceed the profile recommendation. Two more classes have no numeric recommendation in the current table. Owners can use the per-class record to shorten credentials that can renew, document decisions for the others and exercise remaining protected consumers. [Per-class evidence](observations.json)

The Faithnet custody operator can run `akcs operator --config <config> check-mcp-envelope --tenant-id <tenant> --subject <dedicated-workload-subject>`. It checks the active binding, its two allowed operations, its key purpose, and the active wrapped key version. The production receipt must show `CVM_WRAPPED`. After provisioning the caller and its Worker binding, run `pnpm exec tsx scripts/verify-faithnet-resource-subject.mts --check-connector-consent` from this checkout to observe attachment, protected read, expiry and reattachment. [Read-only operator check and runbook](https://github.com/agentictrustlabs/faithkms/commit/d2c9fd47b2c6e75f48b484967f374f564ab4d9b2)

## M17 · Adapter security

| Boundary | Result |
| --- | --- |
| Faithnet Town A2A | The Python A2A SDK 1.4.0 resolved the released Town card, matched it to the signed release and called town.estate over its advertised JSON-RPC 1.0 interface. The reply identified Faithnet Estate and its two declared MCP servers. |
| Faithnet Home MCP | The MCP SDK 1.32.2 negotiated protocol 2025-11-25. Dave and David each authenticated via PKCE, read the protected resource, and called my_runs. Each response identified the correct native agent. |
| Standards | All 13 candidate source digests matched the bytes served by their publishers. The check also retrieved the three distinct security RFC texts. Registry Kit 0.0.0-alpha.31 matched 0 of 13 complete reviewed entries. The release check compares source URI, digest and the set of RFC references. |
| Canonical registry and Estate approval | All six published definitions still matched the older approvals in the serving Estate release. None matched the six reviewed candidate digests. Across these definitions, 60 distinct capabilities still lack an adapter declaration. |
| Registry release pipeline | The compiled adapter declaration check and typecheck passed. The shared offline ontology preflight failed with 53 findings across several domains, including missing build inputs. |

Registry publication, Estate approval of the six digests, adoption of the reviewed standards lock, and peer evidence for the remaining enabled adapters are still required. The two live client exchanges above cover one operation on each named interface. [Reviewed definitions](../faithnet-boundaries-2026-12-05/candidate-review.json) · [Registry CI job](https://github.com/agentictrustlabs/skills/actions/runs/47450508911/job/145450761541)

To repeat the Estate peer check, run `pnpm exec tsx scripts/verify-faithnet-resource-subject.mts --check-mcp-peer`. For Town, run `uv run --script scripts/verify-faithnet-town-peer.py <ap-town-checkout>/apps/town-agent/released/faithchain-card.json` with the released Town checkout at `26a7415ad83b297a4e612f358b289be516ffd4ae`. The checks use the published protocol clients. [A2A Python SDK](https://github.com/a2aproject/a2a-python) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

## Evidence retention

The operator uploaded the measurement JSON to private Cloudflare R2 and read it back byte-for-byte from `faithnet-runtime-audit-archive/aims-evidence/diagnostics/sha256/efb876d7293d16f1b8fbcf69a9b25d225c2b60755c06be9809b00bd798c162c2.json`. These are supplemental observations. The signed gate reports and the independent assessment conditions are recorded in the original release assessment. [Archived assessment](../faithnet-boundaries-2026-12-05/README.md)
