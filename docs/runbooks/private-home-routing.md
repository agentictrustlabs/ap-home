# Choosing whether a Home appears on an agent’s public profile

Spec 470 §7.1, local integration only. Use synthetic agents. This change controls the public Home route and email lookup. It does not certify private church membership, erase previous disclosures or conceal the network on which an account exists.

## Deployment modes

| `NEXT_PUBLIC_HOME_ROUTING` | New sign-in and recovery | Email lookup |
| --- | --- | --- |
| Unset or `legacy` | Current behavior, including automatic estate declaration when configured | Existing default |
| `owner-choice` | Leave the public route unchanged until an explicit action in Visibility | Requires an explicit yes |

Use one mode throughout an estate. Set the same value for the Next build, server and any operator invoking `scripts/declare-estate.mts` (process environment or that estate's local key configuration). Set the existing chain ID, `NEXT_PUBLIC_ESTATE_NAME` and the exact HTTPS origin in `NEXT_PUBLIC_HOME_ORIGIN`. A browser build embeds the public values. Retire clients built with automatic declaration before private enrollment. Do not roll back to an automatic build or run an older backfill after enrollment. A stale client with signing authority could disclose a route. This is an application safeguard, not a contract restriction.

## Synthetic acceptance check

1. Start two unnamed accounts with the same enrollment settings. Continue without publishing. Sign in on a fresh browser and repeat with the recovery flow. Check the account profile directly. It should have no new `atl:estate` entry. A public name is a separate operation. An existing public route stays visible until the owner withdraws it.
2. In Visibility, read the public route. Publish explicitly on one synthetic account. Verify it independently. Withdraw the route and verify the current value is empty. An unreadable route or a different estate should block either change. Historical records and retained copies may still identify the relationship.
3. On the main Home address, download the signed private file from Visibility. The file contains the agent, estate, Home, chain and times in readable form. Protect it in transit. It expires after 24 hours. It grants no access.
4. Independently open the trusted Home address on another device. Select **Return by email** and choose the file, or confirm the Home directly. The verifier uses the chosen Home's public keys. A file cannot choose another host. An email code and an existing linked agent are required. A wrong agent, expired file or wrong Home must stop the return without linking, creating an account or disclosing a new route.
5. Compare public views before issuance, after issuance and across publication periods. Home login records remain private to service operators. The legacy mixed Estate Member regression shows a distinguishable first non-empty scheduled publication. This separate control does not establish privacy for an organization credential. Do not claim the full T18 observer test passed.

## Local checks

```sh
pnpm --filter @ap-home/home typecheck
(cd apps/home && pnpm exec vitest run --maxWorkers=4)
(cd apps/vault && pnpm exec vitest run test/estate-membership-issuance.test.ts test/credential-status-acts.test.ts)
```

These exercise the routing decision, email recovery and discovery gates, signed file issuance and verification, and the existing mixed issuer. They exclude live devices, real chain writes and real memberships.
