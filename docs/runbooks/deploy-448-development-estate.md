# Deploying the spec 448 hardening to a development estate

Ordered. Every step names what it checks; do not skip a check because the previous step looked fine. A development
estate is one whose `estates/<id>.estate.json` says `"stage": "development"` (all seven today).

The change set: the runtime asks every sponsored or relayed call and every grant store for the Home session of someone
who may act for the account (`apps/agent-runtime/src/stands-for.ts`: the account itself, a session whose credential —
passkey, wallet / demo-persona EOA, or the key service's C_sub — custodies it on chain, or a verified steward); the
vault's holder binding; demo-session marks; plan-bound mandates with one named hand-off exception (`H-4/handoff-pin`).

## 0. Before anything is deployed

1. On the merged branch: `pnpm install --frozen-lockfile --ignore-scripts && pnpm typecheck && pnpm -r test && pnpm run test:estate-scripts`
   and `NEXT_PUBLIC_CHAIN_ID=<chain> pnpm build:home`. All green, counts recorded in the PR.
2. Run the §D demo-persona smoke on the estate **as it is now** and keep the log: sign in as a persona, act as a
   chartered organization, send a message, pay from a treasury, issue a credential, buy a name. This is the "before".
3. Read the deployed Home's demo settings against the declaration:
   `pnpm check:estate-shape -- <id> --home https://<home-host>`. Before this deploy the Home reports no settings
   (expected, listed as a finding); after step 5 it must be clean.

## 1. Vault (first — the runtime and Home depend on its doors)

4. Apply D1 migrations `0015` (retires every `group:` grant; issuers re-issue with `subjectGroupOwner`) and
   `0016_vault_key_revocations.sql` on the estate's vault database.
5. Confirm `TIMESTAMP_ENFORCER` is set on the vault env. Deploy the vault.

## 2. Runtime and Home, in one window

The old Home sends no `session` on sponsored calls and grant stores (every one 401s against the new runtime); the new
Home's organization pages need the runtime's `steward.*` ops. Deploy both back to back.

6. Runtime env: confirm `RPC_URL` (secret), `BRIDGE_NONCES` KV, `INTERACTIONS_SERVICE_SA`, `A2A_INTERNAL_MARKER` (the
   runtime's own genesis stores a new team's planes in-Worker under it), and the custody gate (`BROKER_JWKS_URL`,
   `BROKER_ISS`, `DEMO_SSO_AUD`, and the key-service derivation config — the runtime derives a key-service person's C_sub
   to judge her custody). Set `SIGNUP_DEPLOY_DAILY_QUOTA` (default 200) and `AP_RUNTIME_WAKE_SECRET` for URL-hosted
   runtimes.
7. Choose the instant `T` the new Home goes live (UTC). Set the runtime var `SESSION_PROVENANCE_CUTOVER=T` (unix
   seconds or ISO): every session with no provenance claim issued before `T` must sign in again — this closes the
   window in which unmarked demo sessions minted by the old Home (up to 12 h) would still pass. Alternatively rotate the
   Home's session-signing key (JWKS `kid`) at deploy; do one of the two, and write which in the deploy log.
8. Home: write the declared demo settings, then deploy:
   `npx tsx scripts/estate-oneclick/demo-people.mts --estate <id> --redeploy` (it writes `DEMO_PERSONAS_ENABLED` and
   `DEMO_PERSONA_SYSTEM_SIGNING` from the declaration, exactly `"true"` on a development estate, and redeploys `master`
   — run it after the merge). Deploy the runtime, then the Home.
9. `pnpm check:estate-shape -- <id> --home https://<home-host>` — no `demo-settings` finding. A finding prints the command
   that writes the value.

## 3. After the deploy

10. For each demo organization, load a steward's Home once: the coverage re-issue fires for promptless custody (demo
    persona, Google / email / phone). Confirm `/a2a/interactions/<org>/status` `recordScopes` includes `vault:org.profile`
    and `vault:entitlements.admin`. Passkey and wallet stewards re-issue at their next visit to the organization (one
    prompt); their organizations' grant stores now pass by custody.
11. Re-issue the `group:` entitlements migration 0015 retired.
12. Operator scripts post with a session now (`scripts/lib/home-session.mts`). Key-holding scripts (`add-estate-name`,
    `add-naming-gate`, `provision-skills-sandbox`) need `CHAIN_ID` set and a name the key custodies. Sibling repositories
    still post without one and will be refused until their owners update them: ap-town
    `scripts/provision-naming-service.mts`, ap-federation `scripts/bind-client-key.mts`, skills
    `scripts/enable-org-storage.mts`.
13. Run the §D smoke again (the "after"), plus the live gates whose fixtures use the updated scripts
    (`provision-estate-fixtures` → `backfill-chartered-under`). Compare with step 2's log.
14. Spot-check the flows the review found broken for real people: a passkey person creates an organization with a name
    (reveal + purchase from the new organization, its interactions and delivery grants stored), a Google / email person
    charters a team through the Ask (the team reports no `planesError`), a playbook hand-off to a specialist (a payment to
    the runtime's service agent; a card-room coach) completes — its receipt carries `authority exception H-4/handoff-pin`.

## Carried open (not fixed by this deploy)

- H-4 off-chain replay (`planDigest` omits `idempotencyKey`) and the hand-off exception itself: removed when the Ring-0
  harness / delegation hardening is published and the pins move.
- H-14 consent digest: waits on the Ring-0 contracts typehash.
