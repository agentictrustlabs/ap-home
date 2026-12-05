# DEPLOYER — who deploys what

**This repository deploys Faithnet: the Home at `www.faithnet.me` and the Workers behind it, on faithchain.**
(The owner's decision, 2026-10-04: ap-home becomes the one place faithnet deploys from; Ring 0 —
`agenticprimitives` — keeps packages and contracts only. This supersedes the 2026-09-12 shape, in which this
repository deployed a separate `home-*` estate and "never Faithnet".)

Three names, three things — never one word for two of them:

| Name | What it is | Where it appears |
| --- | --- | --- |
| **faithchain** | the chain (Azure, id 34348, free gas, dev-mode paymaster) | `CHAIN_ID`, `RPC_URL`, the contract addresses — vars, never an env name |
| **Faithnet** | the deployment: `www.faithnet.me` + the `*-faithnet` Workers | `[env.faithnet]` in every Worker's `wrangler.toml` |
| **Home** / `ap-home` | this product and this repository | package names `@ap-home/*` |

Shared with other products on purpose: **discovery** (`discovery.faithnet.io` — the public KB, its own repository) and
the **AKCS pilot** (`akcs-pilot.faithnet.io`, the KMS operator's).

## The map

| Directory | Package | Worker (`[env.faithnet]`) | Host | Deployer |
| --- | --- | --- | --- | --- |
| `apps/home` | `@ap-home/home` | — (Next.js on Vercel, project `faithnet-home`) | `https://www.faithnet.me` | Vercel from `master` |
| `apps/agent-runtime` | `@ap-home/agent-runtime` | `demo-a2a-faithnet` | `a2a.faithnet.io`, `*.faithnet.ai/*`, per-agent hosts | `wrangler deploy --env faithnet` |
| `apps/vault` | `@ap-home/vault` | `demo-mcp-faithnet` | `mcp.faithnet.io` | " |
| `apps/edge` | `@ap-home/edge` | `demo-edge-faithnet` | `edge.faithnet.io` | " |
| `apps/home-mcp` | `@ap-home/home-mcp` | `home-mcp-faithnet` | `home-mcp.faithnet.io` | " (a Worker, deployed with wrangler. The Vercel project also named `home-mcp`, root `apps/home-mcp`, is not how it deploys: it builds on every push to `master` and serves the static `home-mcp.vercel.app`, which nothing in this repository points to) |

Every value lives in `[env.faithnet.vars]` — no `--var` injection. Dry-run first:
`wrangler deploy --env faithnet --dry-run --outdir <scratch>`. The runtime's Container image installs
`@agenticprimitives/runtime-member` + `acp` from npm at the versions pinned in `runtime-container/Dockerfile`.

Deploy order (each needs the one before it reachable): vault → agent-runtime → edge → home-mcp → the Home.

The Faithnet agent-runtime deploy checks the configured `WANDERWELL_STUDIO` binding before upload. After publication it checks the Fairy Shimmers Agent Card and makes a read-only Studio request to the registered business. An unpublished customer page is a valid result when the business agent confirms it.

The chain RPC gateway (`faithchain-rpc-gateway`, `rpc.faithnet.io`) is a TOWN service: it serves every estate on
faithchain, and it deploys from [`ap-town`](https://github.com/agentictrustlabs/ap-town) (`apps/chain-gateway`) since
2026-10-05 (spec 429). The town's other services — the registry, the public graph, discovery — deploy from there too.

## Rules

- **Worker names, Durable Object class names, DO bindings and migration tags are NEVER renamed** — that orphans
  storage. They are the names faithnet has always deployed under (`demo-a2a-faithnet`, …); the directories were renamed,
  the deployment was not.
- **One deployer per estate, and now only one copy.** Once faithnet deploys from here, nothing in Ring 0
  deploys it again. Nor does ap-demos: its `apps/demo-a2a`, `apps/demo-mcp` and `apps/demo-edge` were copies of
  the pre-split config and carried `[env.faithnet]` under the same Worker names until 2026-10-13, so a deploy
  from either tree landed on the same live Worker — which is how a retired `global-church` executor went back
  into production that day. **Resolved at the root on 2026-10-13:** the Base Sepolia / Impact estate those
  copies served was retired and all five duplicates deleted there (`apps/demo-a2a`, `-mcp`, `-edge`,
  `-sso-next`, `home-shared`), so `apps/agent-runtime`, `apps/vault`, `apps/edge`, `apps/home` and
  `apps/shared` here are the only copies that exist. `faithnet-b` is gone too — `demo-a2a-faithnet-b` /
  `demo-edge-faithnet-b` no longer exist on the account. What ap-demos still deploys is two MCP services on the
  richcanvas account (`demo-gc-pg`, `gc-ligonier-catalog`) that **faithnet agents read**, so its consumer is
  this runtime; see ap-demos `DEPLOYER.md`.
- **Faithnet's Playwright coverage lives in the wrong repository.** 17 files in ap-demos `tests/e2e-sso` test
  faithnet; there is no `tests/` directory here. They were kept there when the estate around them was retired,
  rather than deleted. Moving them is an open job.
- **Dependencies are locked.** `pnpm-lock.yaml` is committed; CI, the Vercel build and the one-click build install it
  with `--frozen-lockfile --ignore-scripts` (`pnpm.onlyBuiltDependencies` allow-lists the only two packages with
  install scripts, `esbuild` and `workerd`, for a local `pnpm install`). Workers deploy with the workspace-pinned
  `wrangler` (`pnpm exec wrangler`; the root pins the same `4.93.0` as the apps) — nothing is fetched with `npx -y`.
  **Move the `@agenticprimitives/*` pins with `pnpm pins:bump`** (`ap upgrade --pin newest`: rewrites every pin and
  `agentic.lock.json` to one coherent set, runs `pnpm install` + `dedupe`, then `ap doctor`); for a specific version
  `pnpm exec ap upgrade --pin <version>`. Commit the pins and the lockfile together. Advisories: `pnpm audit --prod`.
- **The hand deploy is guarded.** Each app's `deploy` script (`pnpm --filter @ap-home/<app> run deploy -- --env <id>`; vault, edge and home-mcp through `scripts/wrangler-deploy.mjs`, which drops pnpm's forwarded `--` and refuses without an `--env` declared in that app's wrangler.toml — a deploy never falls through to the top-level config, as it did on test-one on 2026-12-02) first runs `scripts/guard-deploy.mjs`, which refuses unless `HEAD` is exactly `origin/master` and the tree is
  clean. A development estate or a deliberate exception: `AP_DEPLOY_OVERRIDE="estate=<id> <why>"` or `"<commit sha> <why>"` (it must name the estate or commit it covers; printed, not silent). A bare
  `wrangler deploy` typed by hand bypasses it; GitHub's required reviews on `master` and the owner settings in
  `docs/runbooks/github-settings.md` are what actually gate what reaches a live estate.
- **Deploy from a tree that is up to date with `origin/master`.** On 2026-10-13 a deploy from a tree that
  predated a merged PR put a retired `global-church` executor back into `EXECUTORS` in production. `git fetch`
  and merge before `wrangler deploy`; the config is in the file, so a stale file is a stale deployment.
- `wrangler deploy` deletes triggers created out of band — custom domains and crons are declarative in `wrangler.toml`.

## imbnet (impact-agent) — the second estate

Its own chain (hopechain, 34349 — a generation-3 deployment with the payload-classes enforcer and the treasury spend
policy), its own custody root, relay key, interactions key, service agents, vault, Workers and Home. An imbnet person is
a different Smart Agent from a faithnet person of the same name: a KMS-custodied home is a CREATE2 address over a derived
custodian and the roots differ. Its Home is `www.impact-agent.me` (the passkey rpId is that hostname; never the Vercel
alias); its A2A zone is `impact-agent.io`.

| Directory | Worker (`[env.impact-agent]`) | Host |
| --- | --- | --- |
| `apps/home` | — (Next.js on Vercel) | `https://www.impact-agent.me` |
| `apps/agent-runtime` | `imb-runtime` | `a2a.impact-agent.io` |
| `apps/vault` | `imb-vault` | `mcp.impact-agent.io` |
| `apps/edge` | `imb-edge` | `imb-edge.richardpedersen3.workers.dev` |
| `apps/home-mcp` | `imb-home-mcp` | `imb-home-mcp.richardpedersen3.workers.dev` |

Bring up a new estate (or rebuild this one's keys, which orphans every account the old ones custody):

```
npx tsx scripts/bootstrap-estate.mts --estate <name>   # keys + the two service agents, on chain
scripts/set-estate-secrets.sh <name>                   # the secrets, each to only the Workers that share it
pnpm --filter @ap-home/vault run deploy -- --env <name>   # then agent-runtime, edge, home-mcp
wrangler d1 migrations apply demo-mcp-<name> --remote -c apps/vault/wrangler.toml --env <name>
```

`.estate-<name>.local` (0600, gitignored) is the only copy of the custody root. Losing it loses every person's home on
that estate; copying it elsewhere copies the authority to be every one of them.

**Key service.** imbnet has its own tenant (`imb`) on the shared key service (`AKCS_BASE_URL`, `AKCS_TENANT_ID` in
`[env.impact-agent.vars]`): the relay and interactions-session keys (`AKCS_RELAY_KEY_ID`, `AKCS_INTERACTIONS_KEY_ID`),
a caller per Worker bound by profile (`estate-runtime`, `estate-vault`), and the organization's ISSUING key
(P-256, purpose `issuer-key:<org>`), which signs credentials only under issuance evidence the runtime mints with the secret
`ISSUANCE_EVIDENCE_ES256_KEY` under the pinned `ISSUANCE_EVIDENCE_ISSUER` / `ISSUANCE_EVIDENCE_AUDIENCE` (the key's JWK is in
the key service's evidence JWKS). A tenant is an estate boundary: one per estate, allowlists exact.

**What the federation takes from this estate.** The projector anchors an organization's live-credential row from the
organization's own vault: `scripts/issue-self-host-vault-credentials.mts <org> --by <steward> --delegate <projector key>
--interactions <this estate's interactions SA> --scope 'vault:federation.projection-submission:*' --ops read,write`
writes the credential the projector holds as `VAULT_CREDENTIALS_ISSUER_<ID>`.

What imbnet deliberately does NOT have, each failing closed rather than quietly:
- **A paid-name gate key** — `NAMING_GATE_PRIVATE_KEY` is the town clerk's, not an estate's; registering a priced name
  from this Home refuses until the town issues it a gate credential.
- **Mail** — no inbound routing and no sending rail: an email invitation is refused, not dropped.
- **Google sign-in** — no OAuth client for this redirect URI; the demo and credential paths are the way in.
