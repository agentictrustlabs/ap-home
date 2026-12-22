# Demo isolation at launch

Spec 458 treats the first open-source upload as a public launch milestone.
Before that upload and again before production, check the proposed production
authority inventory against the demo population. Keep spec 448 §D development
sign-in, persona switching, ordinary approvals and sign-out available. A demo
person and an organization must always use distinct Smart Agents.

## Offline checklist

1. Run `pnpm exec tsx scripts/check-demo-isolation.mts` in the Home checkout.
   It reads the public display roster only. The summary is intentionally
   incomplete and exits nonzero. A public roster cannot prove current custody.
   `missingAccounts` counts distinct people and organizations lacking reviewed
   custody records, even when an earlier custodian address is public.
2. Review **public addresses only** with the operator. Account for every
   historical demo identity, each additive roster including stewards, known
   custodian aliases and the organizations they control. Treat roster hints
   as exclusions even after a replacement. Collect a separate current clerk
   observation for the same chain as the operator's record. A familiar name
   or an earlier assignment cannot establish current authority.
3. Pipe a reviewed JSON object to
   `pnpm exec tsx scripts/check-demo-isolation.mts --review` on standard
   input. Never supply signing rosters, keys, personal data or credentials.
   Keep the review outside source control. Use the following exact fields.

| Field | Required data |
| --- | --- |
| `demoCustody` | Array of `{sa, custodians}` objects for every person and organization in the public roster, plus additional demo accounts. Each account has a nonempty list of public custodian addresses. |
| `otherDemoAddresses` | Extra former or current demo addresses, including old custodians. Use an empty list only after review. |
| `operatorClerk`, `observedClerk` | Separate `{chainId, address}` records identifying the current naming clerk's public signer. |
| `retiredClerks` | All retired clerk signer addresses, or an empty list after review. |
| `productionAuthorities` | Proposed signers, custodians, accounts, delegates, administrative roles and service principals, including the current clerk. |
| `productionDemosDisabled` | Boolean `true` after independently verifying that demo settings, credentials and roster bindings are absent or disabled on the intended production target. |

4. Resolve missing evidence, mismatched clerk records and address overlaps
   before proceeding. Retire any stale grant and verify replacement authority
   separately. Re-run after every role or roster change.
5. Run `pnpm test:release-tools` for the offline comparison regressions.
   Exercise the development sign-in, account switch, approval and logout
   regressions. Confirm ordinary sign-in remains available with demos off.

The check compares supplied evidence offline. Its output contains counts and
fixed issue codes only. A successful comparison cannot establish record
completeness, freshness, on-chain authorization or revocation. Owner review
and the normal deployment checks remain required.
