# Choosing whether a Home appears on an agent’s public profile

Spec 470 §7.1, local integration only. Use synthetic agents. This change controls the public Home route and email lookup. It does not certify private church membership, erase previous disclosures or conceal the network on which an account exists.

## Deployment modes

| `NEXT_PUBLIC_HOME_ROUTING` | New sign-in and recovery | Email lookup |
| --- | --- | --- |
| Unset or `legacy` | Current behavior, including automatic estate declaration when configured | Existing default |
| `owner-choice` | Leave the public route unchanged until an explicit action in Visibility | Requires an explicit yes |

Use one mode throughout an estate. Set the same value for the Next build, server and any operator invoking `scripts/declare-estate.mts` (process environment or that estate's local key configuration). Set the existing chain ID, `NEXT_PUBLIC_ESTATE_NAME` and the exact HTTPS origin in `NEXT_PUBLIC_HOME_ORIGIN`. A browser build embeds the public values. Retire clients built with automatic declaration before private enrollment. Do not roll back to an automatic build or run an older backfill after enrollment. A stale client with signing authority could disclose a route. This is an application safeguard, not a contract restriction.

## Opting a Home into the private trial

Before enrolling either test person, configure a separate synthetic Home with both `NEXT_PUBLIC_HOME_ROUTING=owner-choice` and `NEXT_PUBLIC_HOME_CREDENTIALS=private`. The latter requires owner-choice routing. An unknown setting or incompatible combination stops initialization. Unset or `automatic` preserves current issuance, even with owner-choice routing. Do not infer privacy from routing alone.

The private trial suppresses the automatic Estate Member and Email Verified request, its retry after vault setup, the post-login prompt and the Credentials page’s automatic connection to the bundled issuer and Commons. It leaves the vault, credential requests and held badge list available. The separate account-only email card can read status with its existing authorization. Opening the legacy panel requires explicit consent and may disclose the Home association. Neither option issues a church membership. That requires its own organization request and approval.

In the trial, a person’s own authorized vault listing can show **Organization membership record · Stored** for an account or Smart Agent receipt. This means only that a recognized record key is listed. The badge does not open the record, fetch issuer details, verify standing or expose which organization it concerns. No additional grant is requested. A grant that cannot list the key yields no badge. Never treat absence of a badge as proof of non-membership.

This is a deployment-wide browser safeguard. It does not enforce consent on the server, revoke a prior disclosure, migrate existing sessions or provide a per-relationship enrollment choice. A stale client, direct API call or separate integration could still invoke legacy issuance. Keep this trial isolated from real members and sensitive data.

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
(cd apps/home && node --test test/session-estate-request.test.mjs test/estate-credentials.test.mjs)
(cd apps/vault && pnpm exec vitest run test/estate-membership-issuance.test.ts test/credential-status-acts.test.ts)
```

The synthetic observer test in [private-home-observer.test.ts](../../apps/home/server/connect/private-home-observer.test.ts) compares two email sign-ins against the same broker. Only one private vault fixture lists a signed account membership. Both complete initial sign-in, ordinary return, recovery by email and return using a signed file. Both remain absent from public email discovery. Automatic declaration reaches neither a signer nor RPC. The only outbound fetch in this test is the same anonymous Home key request for both files.

The browser tests cover the real session provider, optional post-sign-in prompt, a public name supplied by a fixture, the prior-publication warning, and the separate consent action. The mixed issuer’s scheduled publication tests provide an independent control for the first non-empty period.

The Home tests substitute custody, mail delivery, authorized vault listings and chain responses. They validate a public name proposal without publishing it and simulate another browser with no local state. Email return here means access to the existing account. Controller recovery, account migration, live registry and network observations, old clients, server enforcement and the organization issuer’s public cadence require separate evidence.
