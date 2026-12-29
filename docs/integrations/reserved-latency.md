# Measuring reserved account latency

Measure sign-in options, credential verification, vault access and workspace admission separately. The time a person spends reading a message or confirming a passkey is outside the server measurements here. Do not add together timings from different fixtures or treat these results as production promises.

## What changed

- Home reads independent sign-in limits together. It still checks limits before charging any budget and uses ordered atomic increments. The private custody challenge and predicted address can be computed in parallel.
- The gate reads a pinned enrollment alongside the account state. A grant list opens at most four records at once and rechecks withdrawals before returning. A one-use display name still has independent checks at the protected resource and an atomic consume at release.
- A workspace session pins both vault references before opening them. The vault opens the two encrypted records in parallel, checks their contents against each other and checks both rows again before release. This reduces key unwraps from three to two on a successful lookup. Deploy the private vault and account service before the gate.
- Home verifies the workspace consent and the profile read at one canonical checkpoint. It verifies both revocation flags and pins before sending either signature to a read-only simulation. The final head check still runs. On a stable undeployed address this takes three RPC batches and two verified head reads for the pair, down from eight batches and four head reads in succession. The initial unsigned batch is larger. A failed check never retries using weaker evidence.

## Local results

In a 20-sample experiment on 29 December 2026, each simulated remote service call waited 12 ms. The HTTP broker for workspaces, ledger, signing and signature recovery ran locally. A disposable controller replaced hosted custody, an in-memory record store replaced the encrypted vault and simulated responses replaced the governor and RPC. Each service method has a fixed delay regardless of internal cost. This isolates the effect of fewer sequential waits. The baseline uses the same timing test on Home commit `4287a327`.

| Operation | Baseline median / p95, ms | Parallel median / p95, ms |
| --- | ---: | ---: |
| First email enrollment after broker authentication | 76.8 / 78.1 | 64.1 / 64.6 |
| Returning email enrollment | 77.1 / 78.8 | 64.3 / 65.5 |
| Private summary without active grants | 25.2 / 25.5 | 12.9 / 13.3 |
| Grant a one-use display name read | 130.8 / 132.4 | 105.0 / 106.8 |
| Consume that read | 134.3 / 137.7 | 84.9 / 88.6 |
| Review an invitation | 38.8 / 39.3 | 26.1 / 26.9 |
| Approve and join | 146.8 / 151.3 | 107.4 / 111.6 |
| Redeem the code | 81.1 / 82.2 | 43.0 / 45.3 |
| Check session status | 80.7 / 81.3 | 42.3 / 43.9 |
| Read reciprocal membership proofs | 81.0 / 82.9 | 42.5 / 44.7 |

Run the same local service experiment from this checkout with

```sh
AP_WORKSPACE_TIMINGS=20 pnpm --dir apps/agent-runtime exec vitest run test/reserved-workspace.test.ts -t 'measures reserved'
```

An independent local Anvil run uses actual contracts, sealed test records, a synthetic email inbox and the Spec 470 test reader. With 20 samples per scenario, verification through the first Home summary was 38.8 ms before and 39.5 ms after at the median. The corresponding p95 was 51.8 and 55.8 ms. A one-use read went from 76.4 to 72.4 ms at the median. Local sign-in showed no clear speedup. Head changes also cost time. This fixture uses a different chain reader from the released Worker. Exercise the release reader separately to verify actual batch counts and denial cases.

```sh
# AP_ISSUER_CORE points to a built checkout with the Spec 470 integration fixtures.
FOUNDRY_OFFLINE=true AP_PRIVATE_TIMINGS=20 pnpm --dir apps/agent-runtime exec vitest run test/private-agent-integration.test.ts
FOUNDRY_OFFLINE=true pnpm --dir apps/agent-runtime exec vitest run test/private-agent-reader.test.ts
pnpm --dir apps/vault exec vitest run test/private-agent-storage.test.ts
```

## Encrypted vault and workspace status

This separate test checks an existing workspace session. It runs the Home gate, encrypted vault, key custody adapter and audit writes against a migrated local SQLite database. The key service transport runs in process with either zero or 12 ms of added delay per call. The fixture uses local signers. It excludes initial enrollment, network calls to a hosted database, and the app's A2A and private MCP checks.

Each row uses three warmups and 20 measured requests per version. The same status fixture ran on `4287a327` and `1b5b5210` on 29 December 2026. Every request succeeded, with three audited unwraps before and two after. Both versions refused access when the key service failed.

| Added wait per key call | Before median / p95, ms | After median / p95, ms |
| --- | ---: | ---: |
| None | 5.3 / 7.8 | 4.0 / 6.0 |
| 12 ms | 43.4 / 45.1 | 16.2 / 18.1 |

Run the current version from the repository root. The test checks the number of unwraps and audit entries. It prints elapsed times without imposing a machine-dependent timing limit.

```sh
AP_WORKSPACE_TIMINGS=20 pnpm --dir apps/vault exec vitest run test/private-agent-storage.test.ts -t 'measures encrypted'
```

## Reading the enrollment and membership together

Each call to the gate for `status` or `related-orgs` now selects both encrypted envelopes in one database snapshot. It still unwraps and audits each key separately and checks both rows again before releasing either result. The governor can request its invitation and roster entry together when the same delegation covers both records. A scope denial can omit a row in a batch, so the governor requires both keys and an explicit null for an absent membership. A failed batch never triggers a retry under another grant.

| Work per lookup | At `430ab19d` | With grouped reads |
| --- | ---: | ---: |
| Vault object queries, including the final liveness check | 3 | 2 |
| Audited key unwraps for a valid pair | 2 | 2 |
| Governor vault calls with one grant covering both records | 2 | 1 |
| Governor vault calls with separate grants | 2 | 2 |

The gate and governor fixtures count these calls independently. The older relationship path still rechecks the session after reading the relationship from KV. Each gate call checks current authorization afresh.

The 20-sample local encrypted status test above with 12 ms per key call measured 16.59 ms median and 17.91 ms p95 before grouping the queries, then 16.53 ms median and 17.97 ms p95. This shows no meaningful timing change on local SQLite. Hosted database and signed governor requests need separate live measurements.

## Live measurement still needed

For each estate measure first visit and reconnect separately. Record the distribution for discovery, code verification through summary, cold and warm encrypted reads, a confirmed write, private workspace status, membership check, A2A and the final private MCP response. Separate first-use key provisioning and finality catch-up. Include denial, withdrawal and outages in the run. Track counts, durations, method and a coarse outcome only. Exclude identifiers, prompts, codes, signatures, grants, credentials and record contents. A fast sign-in options response says nothing about the cost of an authenticated request.
