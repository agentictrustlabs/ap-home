# Deploying the spec 448 hardening to a development estate

Ordered. Every step names what it checks; do not skip a check because the previous step looked fine. A development
estate is one whose `estates/<id>.estate.json` says `"stage": "development"` (all seven today).

The change set: the runtime asks every sponsored or relayed call and every grant store for the Home session of someone
who may act for the account (`apps/agent-runtime/src/stands-for.ts`: the account itself, a session whose credential —
passkey, wallet / demo-persona EOA, or the key service's C_sub — custodies it on chain, or a verified steward); the
Home's private-resolution proxy asks the same predicate before it spends the resolver's operator token; the vault's
holder binding; demo-session marks and the session cut-over; plan-bound mandates with one named hand-off exception
(`H-4/handoff-pin`); a sponsored deploy is either the person's own (her session's credential custodies the new account,
capped per person per day) or a sign-up (counted against the estate's day and limited per source address).

## 0. Before anything is deployed

1. On the merged branch: `pnpm install --frozen-lockfile --ignore-scripts && pnpm typecheck && pnpm -r test && pnpm run test:estate-scripts`
   and `NEXT_PUBLIC_CHAIN_ID=<chain> pnpm build:home`. All green, counts recorded in the PR.
2. Run the §D demo-persona smoke on the estate **as it is now** and keep the log: sign in as a persona, act as a
   chartered organization, send a message, pay from a treasury, issue a credential, buy a name. This is the "before".
3. Read the deployed Home's demo settings against the declaration:
   `pnpm check:estate-shape -- <id> --home https://<home-host>`. Before this deploy the Home reports no settings
   (expected, listed as a finding); after step 8 it must be clean (step 9).

## 1. Vault (first — the runtime and Home depend on its doors)

4. Apply D1 migrations `0015` (retires every `group:` grant; issuers re-issue with `subjectGroupOwner`) and
   `0016_vault_key_revocations.sql` on the estate's vault database.
5. Confirm `TIMESTAMP_ENFORCER` is set on the vault env. Deploy the vault.

## 2. Runtime and Home, in one window

The runtime and the Home deploy in the SAME window, runtime first, Home straight after. The old Home sends no `session`
on sponsored calls and grant stores (every one 401s against the new runtime); the new Home's organization pages need the
runtime's `steward.*` ops, its resolution proxy needs the runtime's `/session/may-act-for`, and its organization, team
and treasury deploys send a session the old runtime ignores. Pick a quiet time: at the end of this section every person
on the estate signs in again (step 7).

6. Runtime env: confirm `RPC_URL` (secret), `BRIDGE_NONCES` KV, `INTERACTIONS_SERVICE_SA`, `A2A_INTERNAL_MARKER` (the
   runtime's own genesis stores a new team's planes in-Worker under it), and the custody gate (`BROKER_JWKS_URL`,
   `BROKER_ISS`, `DEMO_SSO_AUD`, and the key-service derivation config — the runtime derives a key-service person's C_sub
   to judge her custody). `AP_RUNTIME_WAKE_SECRET` for URL-hosted runtimes. Home env: `A2A_CUSTODY_URL` must name this
   runtime — the Home's `/connect/resolution` asks it whether a session may act for a grant's issuer, and refuses every
   publish, issue and revoke without it.
   Sponsored deploys (`/session/deploy` build, `/session/deploy/submit`) are one of two kinds:
   - **Her own deploy** — the call carries a CUSTODY-GRADE Home session and the session's own credential (the passkey,
     wallet / demo-persona EOA, or key-service C_sub that signed it) is a custodian or the initial passkey of the new
     account, read from the deploy's init data (the build's `custodians` / `passkey`; at submit, the factory's
     `createAgentAccount` params decoded from the initCode). This is every organization, team and treasury a signed-in
     person creates. Counted per person per UTC day against `SESSION_DEPLOY_DAILY_CAP` (declared in the estate's
     `runtimeSettings`, which `deriveVars` writes into `[env.<id>.vars]`; builders declare 50; undeclared, the runtime
     uses 50). Over it: 429 "you have created the most agents this estate sponsors for one person today". KV key
     `quota:session-deploy:<person agent, lowercase>:<YYYY-MM-DD>` in `BRIDGE_NONCES`.
   - **A sign-up** — no session, or a session that names no credential (login-grade). Each submit is limited per source
     address (10 an hour, IN MEMORY: it bounds one address within one Worker isolate; it does not bound an address
     spread across isolates or colos, survives no restart, and does nothing against many addresses), then counted
     against the estate's day: `SIGNUP_DEPLOY_DAILY_QUOTA`, default 200 a UTC day, KV key
     `quota:signup-deploy:submit:<YYYY-MM-DD>`. Builds are not counted (30 a minute per address, per isolate). The
     estate-wide quota is the only cross-isolate bound on sign-ups: many addresses can still use the day; size it to the
     sign-ups you expect.
   A custody-grade session whose credential the deploy does NOT install (an account that is not hers) is refused 403 —
   it is never counted as a sign-up. To reset a day's count:
   `npx wrangler kv key delete --env <id> --binding BRIDGE_NONCES --remote "quota:signup-deploy:submit:$(date -u +%F)"`
   (or `quota:session-deploy:<0xperson>:$(date -u +%F)` for one person)
   (run from `apps/agent-runtime`; wrangler 4 reads the LOCAL store without `--remote`).
7. End every session issued before this deploy. BOTH of the following are required; neither replaces the other.
   - **a. Declare the runtime's cut-over.** Choose `T`, in whole unix seconds, at or a little after the instant the new
     Home will be serving. It is committed before the runtime deploys, so plan it: e.g. `date -u -d '+30 min' +%s` when
     the window starts. Never earlier than the Home going live. A later `T` only means a person who signs in between
     the Home going live and `T` signs in once more after `T`. Then:
     `npx tsx scripts/estate-session-cutover.mts --estate <id> --at <T>`.
     It writes `runtimeSettings.SESSION_PROVENANCE_CUTOVER` into `estates/<id>.estate.json` and
     `SESSION_PROVENANCE_CUTOVER = "<T>"` into `[env.<id>.vars]` of `apps/agent-runtime/wrangler.toml`. Commit both
     before the runtime deploy in step 8. The value lives in the toml so every later `wrangler deploy` keeps it. Never
     set it in the Cloudflare dashboard: the toml declares the env's vars, so the next deploy wipes a dashboard var.
     `pnpm check:estate-shape -- <id>` fails a deployment that disagrees with the declaration. The script takes only
     whole unix seconds, because a value the runtime cannot parse signs every real person out. Effect: the runtime
     refuses every Home session with no provenance claim issued before `T`. That covers the runtime's routes ONLY.
   - **b. Rotate the Home's session-signing key.** The cut-over does not reach the Home's own server routes, where old
     demo sessions stay valid up to 12 h. It also does not reach relying-app id_tokens minted by the old
     `demo-signin as=<anyone>`, which live 7 days by default and up to 30. Only a new signing key ends those. In the
     Home's Vercel project:
     ```
     node apps/home/scripts/gen-broker-key.mjs          # prints the new kid and the private JWK
     vercel env rm BROKER_PRIVATE_JWK production --yes && vercel env rm BROKER_KID production --yes
     vercel env add BROKER_PRIVATE_JWK production       # paste the JWK; mark it Sensitive
     vercel env add BROKER_KID production               # paste the kid
     ```
     Do the same for `preview` if the project has preview targets. For a one-click estate, also replace
     `BROKER_PRIVATE_JWK` and `BROKER_KID` in its custody file `.estate-<id>.local`. Otherwise a resumed build
     reinstalls the old key. The new key takes effect with the Home deploy in step 8. `/jwks` then publishes only the
     new key, so every token the old key signed fails everywhere it is verified: the Home, the runtime, home-mcp and
     relying apps.
   - **What people see:** everyone on the estate signs in again: real people, demo personas and relying-app sessions.
     Nothing they own changes. For up to 5 minutes after the Home deploy, a runtime isolate may still hold the old key
     (its JWKS cache). Anyone who signs in during that window gets "unauthorized" from their agent until it refreshes.
     Running the runtime deploy once more right after the Home is live starts fresh isolates and closes the window.
   Write `T` and the new `kid` in the deploy log.
8. Deploy, in this order, in one window:
   1. Write the declared demo settings to the Home WITHOUT deploying it:
      `npx tsx scripts/estate-oneclick/demo-people.mts --estate <id>` (with the env its header names: `RPC_URL`,
      `FUNDER_PRIVATE_KEY`, `VERCEL_TOKEN`, `VERCEL_TEAM_ID`). It writes `DEMO_PERSONAS_ENABLED` and
      `DEMO_PERSONA_SYSTEM_SIGNING` from the declaration, exactly `"true"` on a development estate. No `--redeploy`
      here: that flag builds the Home at once, before the runtime.
   2. The runtime, from the merged commit that carries step 7a's toml line:
      `pnpm --filter @ap-home/agent-runtime run deploy -- --env <id>`.
   3. The Home, straight after: `npx tsx scripts/estate-oneclick/demo-people.mts --estate <id> --redeploy` (rewrites
      the same settings, then builds `master`). If the Home's Vercel project builds on every push to `master`, the
      merge itself deploys the Home. In that case run 8.1 and 8.2 from the PR's head commit (the commit that will be
      merged) BEFORE merging, then merge.
9. `pnpm check:estate-shape -- <id> --home https://<home-host>`: no `demo-settings` or `runtime-settings` finding, and
   `SESSION_PROVENANCE_CUTOVER` matches the declaration. A demo-settings finding prints the command that writes the
   value.

## 3. After the deploy

10. Organizations whose grant predates the steward-managed scopes (`vault:org.profile`, `vault:entitlements.admin`, …):
    - **Promptless homes** (demo persona, Google / email / phone): the grant is re-issued silently the first time a
      steward loads their Home. For each demo organization, load a steward's Home once.
    - **Passkey and wallet stewards** are never prompted on a page load. The first organization page that is refused
      (`record_scope_denied`) shows them an offer. It says in plain words why the page cannot read, lists the scopes
      one signature adds, and asks them to sign once with their passkey or wallet. The page then loads. The offer
      appears only when their own credential custodies the organization on chain. A steward who holds only a
      stewardship wire is not offered it; an organization custodian has to sign once.
    - Confirm `/a2a/interactions/<org>/status` `recordScopes` includes `vault:org.profile` and `vault:entitlements.admin`.
11. Re-issue the `group:` entitlements migration 0015 retired.
12. Operator scripts post with a session now (`scripts/lib/home-session.mts`). Key-holding scripts (`add-estate-name`,
    `add-naming-gate`, `provision-skills-sandbox`) need `CHAIN_ID` set and a name the key custodies. Sibling repositories
    still post without one and will be refused until their owners update them: ap-town
    `scripts/provision-naming-service.mts`, ap-federation `scripts/bind-client-key.mts`, skills
    `scripts/enable-org-storage.mts`.
13. Private-resolution grants issued through the Home BEFORE this deploy cannot be revoked through it. The Home revokes
    a grant only for a session that may act for its issuer, and it learns the issuer when it forwards the issue. It
    has no record of those older grants. They expire on their own; to withdraw one sooner, the operator posts the id to
    the resolver's `/v1/private/grants/revoke` with `ISSUE_TOKEN`.
14. Run the §D smoke again (the "after"), plus the live gates whose fixtures use the updated scripts
    (`provision-estate-fixtures` → `backfill-chartered-under`). Compare with step 2's log.
15. Spot-check the flows the review found broken for real people. Log each receipt; these checks are the only
    end-to-end proof of the hand-off exception and of KMS charters:
    - a passkey person creates an organization with a name: reveal and purchase from the new organization, its
      interactions and delivery grants stored, and the creation counted against her own per-person cap
      (`quota:session-deploy:<her agent>:<day>` went up by one), not against the sign-up quota;
    - a passkey steward of an organization created before this deploy opens its profile, sees the offer, signs once,
      and the profile loads;
    - a Google / email person charters a team through the Ask, and the team reports no `planesError`;
    - a playbook hand-off to a specialist (a payment to the runtime's service agent; a card-room coach) completes, and
      its receipt carries `authority exception H-4/handoff-pin`.

## Carried open (not fixed by this deploy)

- H-4 off-chain replay (`planDigest` omits `idempotencyKey`) and the hand-off exception itself: removed when the Ring-0
  harness / delegation hardening is published and the pins move.
- H-14 consent digest: waits on the Ring-0 contracts typehash.
