# Runbook — a new estate

**What this stands up:** one more estate on a chain that already has a town: a Home (Vercel), four Workers
(runtime, vault, edge, Home MCP) and an approval Workflow, with its own custody root, service agents, vault, KMS
tenant, naming gate and demo people. Written from impact-agent, the second estate on faithchain (2026-10-11); every step
below was run, and the ones that bit are marked **⚠**. Read
[What an estate is made of](https://github.com/agentictrustlabs/agentic-primitives/blob/main/docs/estate-anatomy.md)
first — it says why each step exists. The town's half (the manifest row, lanes, gateway token, KMS tenant, naming
gate allowance, heartbeat) is
[ap-town's publish-an-estate runbook](https://github.com/agentictrustlabs/ap-town/blob/master/operations/runbooks/publish-an-estate.md);
the two interleave and the order below says when to cross over.

`<estate>` throughout is the wrangler env name (`impact-agent`); Workers are `<prefix>-<job>` (`imb-runtime`,
`imb-vault`, `imb-edge`, `imb-home-mcp`, `imb-approval`). Never reuse another estate's Worker names, DO class
names, bindings or migration tags: they are storage.

## 0a. Start with the builder (spec 441 W4)

```
pnpm estate:new --id <estate> --home-host www.<host> --zone <zone> --town <town>   # writes estates/<estate>.estate.json
pnpm estate:new --id <estate> --plan                                              # the ten steps and their state
pnpm estate:new --id <estate> --run                                               # do what is the tool's; stop at what is not
```

**Read this runbook, but let the tool drive.** It is a resumable plan over ten ordered idempotent steps, and
**nine of them verify themselves** — the KMS tenant and callers from the operator's own status, the tokens by
secret NAME, the harness SA's custody ON CHAIN, the session leaves by asking the Home, and
`pnpm check:estate-shape` last. Run it again after every manual step; it never repeats work that is done.

What it will stop at, and why those two cannot be automated:

- an **operator** step runs on the KMS CVM as the operator of record (one holder today, deliberately — see
  ap-federation 440 §A). The tool runs it when `az` is logged in as that operator and prints it otherwise.
- a **signer** step charters an agent or rotates custody, which SPENDS AUTHORITY. A tool that charters
  unattended can create an agent nobody decided to create.

**The reason to use it rather than the steps below:** everything in §0 and the var tables is DERIVED from five
inputs by `scripts/estate-shape.mts`, which is the only place those vars exist. Hand-typing them is how the two
estates drifted into 30 differing variables, one of which left a private key in a Worker secret (spec 441 §1).
The sections below remain the explanation of WHY each step exists, and the record of the ones that bit.

## 0. Decide what the estate has

| Decision | impact-agent's answer | Why it matters |
| --- | --- | --- |
| A zone of its own? | no — Vercel's and `workers.dev` default hosts | without a wildcard zone there are no per-agent card hosts; agents are reached through the edge by name (the routing rule anyway). The town must declare every host it reaches as a **lane** |
| Chain + contracts | faithchain, the town's | shared by every estate on the chain |
| KMS | **its own AKCS tenant** `imb` | a tenant is a derivation root = an estate boundary |
| Custody root / relay | `local-aes`, in-Worker secrets | moving the root later orphans every home; decide now |
| Mail | reuse `faithnet.ai`'s rail (`invites@`) | a `workers.dev` estate has no mail rail of its own |
| Social sign-in | Google client shared with faithnet (one client holds two secrets) | consent screen is per Google Cloud project, so it shows that project's name |
| Demo people | five of its own, named for the estate | never another estate's roster |

## 1. Town first: the row, the lanes, the token

In `ap-town`: add the `estates:` row (`home`, `edge`, `a2a`, `nameRoots`, `lanes`, `kms: { tenant }`, `workers`,
`vercelProjects`), run `pnpm gen:town`, mint the estate's RPC app token on the chain gateway (`t:<sha256>` in the
gateway's `TOKENS` KV with writes allowed — the bootstrap script needs writes), and a heartbeat token. The chain
gateway caches reads: a just-created address reads as undeployed for a beat — **retry the same read, never switch
mechanism** (ADR-0013).

## 2. Keys and service agents

```
CHAIN_APP_TOKEN=<gateway token> npx tsx scripts/bootstrap-estate.mts --estate <estate> [--dry-run]
```

Writes `.estate-<estate>.local` (0600, gitignored): custody root, relay key, interactions key, the two service
agents deployed on chain (`INTERACTIONS_SERVICE_SA` salt 0 — what grants name; `HARNESS_AGENT_SA` salt 1 — what
the agent acts as), and every shared secret. **This file is the only copy of the custody root.** Losing it loses
every person's home; copying it copies the authority to be every one of them.

**⚠ Formats.** `CSRF_SECRET` and `DEMO_VAULT_LOCAL_KEK_SECRET` are `0x` + 64 hex; `SESSION_JWT_SECRETS` is
`k1:0x<64 hex>`; `BROKER_PRIVATE_JWK` is JSON. **Every value in the file is single-quoted** — a shell-sourced file
strips the quotes from JSON and ships `{kty:EC}`, which fails as an empty-bodied 500 that looks like a downstream
fault. Never build a secret with `node -e '…${var}…'`; write a script file.

## 3. The Workers

Add `[env.<estate>]` to each of the four `apps/*/wrangler.toml` (copy faithnet's block; rename every Worker,
D1 database, KV namespace and queue; `ESTATE_ID = "<estate>"` on runtime and vault — **⚠ the heartbeat once
defaulted to the first estate's id and impact-agent answered as faithnet**; `ESTATE_CENSUS_REGISTRY_ORIGIN` only where
that registry is the estate's own). `SA_BUDGET` is bound across Workers with `script_name = "<prefix>-vault"`.

```
scripts/set-estate-secrets.sh <estate>                      # each secret to only the Workers that share it
pnpm --filter @ap-home/vault run deploy -- --env <estate>   # then agent-runtime, edge, home-mcp (order matters; each runs the deploy guard and refuses an undeclared --env)
wrangler d1 migrations apply <vault db> --remote -c apps/vault/wrangler.toml --env <estate>
```

`wrangler tail` for a `<prefix>-*` name: omit the positional (`wrangler tail --env <estate> -c …`) — the name
gets mangled otherwise.

## 4. KMS: the estate's own tenant

**⚠ The step that cost a day.** The vault's per-person KEKs and the runtime→vault MAC need a KMS tenant. A local KEK
can never work in a deployed Worker (esbuild folds `NODE_ENV === 'production'` to `true`); and this org uses no
Google KMS keys anywhere — a 501 naming `GCP_SERVICE_ACCOUNT_JSON` means "no backend configured", never "add one".

On the AKCS pilot CVM (`az vm run-command invoke -g RG-AKCS-PILOT-WESTUS -n vm-akcs-pilot-0 --command-id
RunShellScript`; `set -a; . /etc/akcs/env; set +a`), as the operator:

```
akcs operator --config /etc/akcs/config.toml create-tenant --tenant-id <t> --name "<Estate>"
akcs operator … bind-caller --tenant-id <t> --issuer https://akcs-pilot.faithnet.internal --subject <prefix>-vault   --name "<prefix>-vault"   --operations data-key-generate,data-key-unwrap,mac-generate,key-create --purposes "*" --audiences urn:mcp:server:person --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes none
akcs operator … bind-caller --tenant-id <t> --issuer https://akcs-pilot.faithnet.internal --subject <prefix>-runtime --name "<prefix>-runtime" --operations mac-generate --purposes "*" --audiences urn:mcp:server:person --protection-levels CVM_WRAPPED,CVM_DERIVED --signing-purposes none
akcs dev mint-token --signing-key /etc/akcs/issuer/issuer-signing-key.pem --kid akcs-pilot-1 --issuer https://akcs-pilot.faithnet.internal --audience akcs-pilot --subject <prefix>-vault   --ttl-secs 31536000
akcs dev mint-token … --subject <prefix>-runtime --ttl-secs 31536000
```

- **Allowlists are exact-match or `*`.** `--audiences` must be the MAC audience the Workers send
  (`MCP_AUDIENCE` = `urn:mcp:server:person`); `--purposes` must be `*` (each person's KEK is purpose
  `vault-kek:<owner>`); the vault needs `key-create` to mint one. Bound without these, every MAC fails
  `AUDIENCE_NOT_ALLOWED`, and the Home shows `interactions_not_enabled` → `vault_key_unauthorized` with
  nothing naming KMS — the text only appears when you `curl /connect/inbox` with a home session.
- **CVM levels only.** `AZURE_HSM_DIRECT` is a real Key Vault HSM key billed per key; the couple of HSM roots are the
  whole Azure spend and every agent key derives from them for free. Leaving the level off the caller makes a
  billable key impossible, not discouraged.
- A binding cannot be edited: `disable-caller --tenant-id <t> --caller-id <id>` and bind a `-2` subject.
- **The two lines above are for an estate whose custody and relay stay `local-aes`** (impact-agent's shape, and the last
  line of this section). The moment an estate moves custody or the relay onto the tenant — faithnet's shape, where
  residents are OIDC-custodied THROUGH it — those operations and `--signing-purposes none` are both wrong, and the
  estate breaks in a way that names nothing. faithnet's two, for when that day comes:
  `--operations status,data-key-generate,data-key-unwrap,derived-signer-resolve,derived-signer-sign,mac-generate,mac-verify,key-create,key-read,key-public-key,key-sign`
  with `--signing-purposes EIP712,ERC4337_USER_OPERATION,EIP7702_AUTHORIZATION,PERSONAL_SIGN_DIGEST,RAW_32_BYTE_DIGEST`.
- **`RAW_32_BYTE_DIGEST` must be listed EXPLICITLY** — it is off by default and a `*` does NOT enable it. The relayer
  signs EIP-155 transaction digests and the interactions-session key signs a 32-byte DEL-001 leaf, so an estate using
  either on AKCS needs it named. Omitting it cost a day: no Worker log line, no gate failure, only
  `plannerTrace.playbookUnreadable` inside an ask reply, after which the harness asked "You have no treasury to be
  paying from" — a credential error wearing a domain question's clothes. **If a KMS change breaks something, read
  `playbookUnreadable` first.** Full account: `ap-federation/docs/runbooks/kms-tenant-for-an-estate.md` §2.
- **Superseded for the runtime by spec 441 W6 (2026-12-21):** the agent runtime now names every act (EIP-712 hashes,
  EIP-191 messages, userOps, EIP-155 transactions) and its caller is bound WITHOUT `RAW_32_BYTE_DIGEST` and
  `EIP7702_AUTHORIZATION` (`estate-new.mts` RUNTIME_SIGNING_PURPOSES, the town profile's `kms.runtimeSigningPurposes`).
  Granting either again to a caller that reaches the relay or interactions-session key re-opens AIMS `raw-digest-signing`.

Then `scripts/adopt-akcs.sh <estate> <vault-token> <runtime-token>` (sets `A2A_KMS_BACKEND=agentic-kms`,
`AKCS_TENANT_ID`, `AKCS_ACCEPTED_PROTECTION_LEVELS=CVM_WRAPPED,CVM_DERIVED`, the two `AKCS_TOKEN` secrets) and
redeploy vault + runtime. Keep the tokens in `.akcs-<estate>-ceremony.local.json` (0600). Custody and relay stay
`local-aes`.

## 5. The Home (Vercel)

Project `<estate>-home`, root `apps/home`, branch of your choice. **`pnpm-lock.yaml` is committed**, and the build
installs it frozen: every `@agenticprimitives/*` pin must be a published version whose peers resolve. After changing
a pin run `pnpm pins:bump` (or `pnpm install`) and commit the regenerated lock with it.

Env (sensitive): the broker/session/CSRF secrets from `.estate-<estate>.local`, `RPC_URL` (the gateway token),
`A2A_CUSTODY_URL` + `A2A_CUSTODY_BRIDGE_SECRET` (the runtime's half), `NAMING_GATE_PRIVATE_KEY` (§7),
`DEMO_PERSONA_KEYS` (§8), Google client id/secret if used. Build-time (`NEXT_PUBLIC_*`, **redeploy after any
change**): chain id/name/RPC, `HOME_ORIGIN`, `A2A_DOMAIN`, `DEMO_EDGE_ORIGIN`, `INTERACTIONS_SERVICE_SA`,
`BRAND_NAME`, `AGENT_NAME_PARENTS`, `DISCOVERY_A2A_URL`, and:

- **⚠ `NEXT_PUBLIC_LOGOUT_RP_APPS`** — defaults to faithnet's relying apps; their `/sso-logout` refuses any other
  Home's return and strands the person on their root. Set `none` until the estate has relying apps of its own.
- Every other `NEXT_PUBLIC_*` default is faithnet's value. Grep `apps/home` for `process.env.NEXT_PUBLIC_` and
  decide each one.

**KV store: its own, and empty.** The login-facet index maps a credential to the agent it opens; a shared store
opens the WRONG Home. `redis-cli … dbsize` must be 0 before attaching (two offered stores had 1,925 and 1,222
foreign keys). `KV_KEY_PREFIX` exists for an unavoidable share; leave it unset on a dedicated store.

## 6. Sign-in

- **Email**: the Home posts to the runtime, which needs a mail rail (`[[env.<estate>.send_email]]`,
  `EMAIL_FROM` at a zone that has one). Hosted builds install the town profile's explicit outbound sender
  and use the estate's display name. Owner-hosted builds set `ESTATE_EMAIL_FROM` to a sender onboarded on
  their own Cloudflare account. Inbound email zones are never copied. `emailSendingEnabled()` reports true from configuration PRESENT, so
  `DEV_OTP_ECHO` is dead on any estate with a custody URL — do not "fix" it by echoing on send failure. An
  operator can read the OTP from the store (`emailotp:<sha256(lowercased email)>`, 600 s).
- **Google**: one client may hold two secrets; add the Home's origin + `/oidc/google/callback` to the existing
  client. The client id is public (readable from `/oidc/google/start`); only the secret is supplied by hand.
- **Demo people** (§8) need neither.

## 7. Names: the estate's own gate

```
npx tsx scripts/add-naming-gate.mts --estate <estate>
```

Mints a gate key into `.estate-<estate>.local` and has `naming.svc` (the town's agent, clerk-signed through the
town profile's relayer) allow it on every priced root from the pinned contracts package. Supply
`NAMING_CLERK_PRIVATE_KEY` in the town's protected build environment, or `--clerk-key-file <file>` locally.
The script verifies the chain, each root's governor, the clerk's custody and every resulting gate approval.
Use `--check` to verify without changing anything. Hosted builds checkpoint the gate key before approval and
install it as `NAMING_GATE_PRIVATE_KEY` before launching the Home. An owner-hosted build reports only the
public gate address; the town's finish step approves it. One gate per Home,
revocable alone. The **domain rule** refuses any label whose `.com`/`.org` exists (`maya`, `mayafernandes`,
`tomasvargas`…) unless a verified email at that domain is on the Home — hyphenated full names were free.

**The domain rule is a setting** (`NAMING_DOMAIN_RULE`, no code change; the owner's choice, 2026-12-21):
`exact` (default) — a name need not exist in DNS, but a name that IS a registered internet domain (`maya.me`) is
refused unless `_ens.<name> TXT "a=<owner>"` names its owner; `label` — the earlier `.com`/`.org` + verified-email
rule; `off` — no DNS check.

### The estate's own name

```
npx tsx scripts/add-estate-name.mts --estate <estate> --agent 0x<estate agent>
```

Registers `<estate>.estate` to the estate agent (`agents.estate` in its declaration; `add-estate-agent.mts` makes it).
Only the `.estate` root's owner or its subregistry delegate may register a child. Once that delegate is `naming.svc`,
the clerk signs the registration through the town relayer and the one-click build does it in its `estate-name` step
with the same `NAMING_CLERK_PRIVATE_KEY` the gate uses; no deployer key and no contracts checkout. Delegating is one
call, once per chain generation, by the root's owner, who keeps the root and can undo it:
`AgentNameRegistry.setSubregistry(namehashRoot("estate"), <naming.svc>)`. The delegate can register free names and
nothing else; it cannot move a name or give the root away. Until then, or when the clerk key does not custody
`naming.svc`, the script changes nothing, says why, and exits 3, and the build leaves the operator note it always did.
A name that exists is verified and never moved. `--check` only reads, and prints the registry, the root's owner and
delegate, `naming.svc` and whether the clerk key custodies it: read every address from that one output, because a
checkout with an older contracts pin names an older registry. For an estate that is already built, run the
`estate-name` workflow with its id.

## 7a. The estate's treasury and federation payments

The estate agent (`add-estate-agent.mts`) is the estate; what it pays with is a treasury of its own, signed with the
estate's own keys — never the deployer's:

```
ESTATE_ENV_FILE=<operator checkout>/.estate-<estate>.local \
  [RPC_URL=<estate RPC, with its gateway token>] [RELAY_PRIVATE_KEY_FILE=<funded relay key>] [DEPLOYMENT_FILE=<town deployments json>] \
  npx tsx scripts/estate-treasury.mts --estate <estate> --services-json <services.json> --gate 0x<the Home's payment gate> \
  [--daily-cap 1000] [--limit 100000] [--check | --run]
```

- **The treasury.** An `org-treasury` whose parent is the estate agent, made as a Home makes an organization's
  treasury: the same factory, custodied by the same credential as its parent (salt 3 over the estate's interactions
  key, beside the service agents' 0 and 1 and the estate agent's 2), typed `treasury` on its profile, and recorded
  as the estate agent's by the public `ap:charteredUnder` edge (proposed by the treasury, confirmed by the estate
  agent, activated). The estate agent must exist first: without it the script exits 3.
- **Estate payments** (spec 460 §0b′), only with `--gate`: as the treasury, `EstateCredits.configure(estate, gate,
  dailyCap, 0)` and `APrim.approve(EstateCredits, limit)`. **The estate id is the treasury's own address padded to 32
  bytes** — the only id `configure` accepts from it, so no one can squat another estate's id. `--gate` is the address
  of the Home's `ESTATE_PAYMENT_GATE_PRIVATE_KEY` (`curl <home>/connect/estate-services` → `gate`). Amounts are whole
  APrim; the flags state the configuration wanted, so a re-run with a different `--daily-cap` changes it, and the
  allowance is set only when it is not exactly `--limit` (payments spend it down; running again restores it).
- **The addresses** come from the Home's own `ESTATE_SERVICES_JSON` document (`apps/home/src/lib/estate-services.ts`):
  `--services-json <file>`, or the env `ESTATE_SERVICES_JSON` holding the JSON itself. Its chain id must be the
  estate's (`CHAIN_ID`, default 34348).

`--check` (the default) only reads and prints the estate agent, whether its treasury exists (and its address), its
type and edge, its APrim balance, whether EstateCredits is configured for it, and the allowance; then what `--run`
would do. `--run` does only what is missing and prints public addresses and transaction hashes, never a key. Exit 0
done or nothing to do · 1 a write failed or the chain disagrees (another account configured the id; a revoked edge)
· 2 usage · 3 the estate agent is missing.

Then the Home: in its `ESTATE_SERVICES_JSON`, `credits.treasury` is the treasury the script printed and
`credits.estateId` is **left out** — it defaults to the treasury's padded address, the id the gate signs payments
for and the operator panel configures. The script says so when the config disagrees. Fund the treasury with the
estate's APrim allocation; until it holds some, every covered payment fails. To stop at once, run it again with
`--limit 0` (revokes the allowance) and/or `--daily-cap 0` (pays nothing until raised).

## 7b. Federation services, automatically

On a town that has joined the federation's coin (APrim, spec 460), the one-click build does §7a itself. Its
`federation` step runs right after `estate-name` (the treasury hangs under the estate agent that step makes): in the
hosted build, and in the owner's `estate` part for an estate on its owner's accounts. It needs no hand-run script, no
hand-set setting and no new secret: it signs with the estate's own keys from the custody file.

**Where the build learns the coin.** The town's descriptor (`/.well-known/ap-town.json`, covered by the town's
signature like everything else the build reads from it) carries a `federation` block once the town has joined:

```json
"federation": {
  "coin": { "commonsChainId": 3431798, "coin": "0x…", "credits": "0x…", "services": "0x…", "desk": "0x…", "bridge": "0x…",
            "commonsSubregistries": { "me": "0x…", "org": "0x…", "church": "0x…", "team": "0x…", "circle": "0x…" } },
  "approvals": "<url where the federation lists approved estates>"
}
```

(`coin.namingUrl` is optional.) No block means the town has not joined: the step reports
`[skipped] federation — the town has not joined the federation coin`, changes nothing, and is not recorded as done.
A re-run after the town joins does the work. A block that is there but malformed stops the build. A town profile in
`scripts/estate-oneclick/towns/` may carry the same block.

**What the step does** (`scripts/estate-oneclick/run.mts`, with the logic in `federation.mts` and
`scripts/lib/estate-treasury-chain.mts`):

1. Mints the estate's **payment gate** key into the custody file (`ESTATE_PAYMENT_GATE_PRIVATE_KEY`, beside
   `NAMING_GATE_PRIVATE_KEY`) and checkpoints it before anything uses it, so a resumed build has the same key.
2. Makes the estate agent's **treasury** and configures **payments** with that gate. This is
   `estateTreasury`, the same code `scripts/estate-treasury.mts` runs: it deploys the treasury, types it, sets up
   `charteredUnder`, and calls `EstateCredits.configure(treasury padded, gate, dailyCap, 0)` and, if a limit is
   declared, `APrim.approve(EstateCredits, limit)`. It then reads the chain again and fails if anything is left.
3. Writes the Home's **`ESTATE_SERVICES_JSON`** (plain): the descriptor's coin block with this chain's `chainId`,
   `credits.treasury`, `credits.estateName` (the estate's name), `credits.dailyCap` and the declared rules. The
   document is parsed back with the Home's own parser before it is written. The step also writes
   **`ESTATE_PAYMENT_GATE_PRIVATE_KEY`** (sensitive, set the same way as `NAMING_GATE_PRIVATE_KEY`), then rebuilds the
   Home. It does both only when they changed.
4. **Checks** that `GET <home>/connect/estate-services` now publishes `gate`, `namingGate`, `treasury` and
   `estateName` with the right values. That public answer is the estate's application to the federation: the
   federation's operator runs `ap-studio federation approve <estate>`, which reads it, trusts the naming gate on
   AP Commons' priced registrars and allocates APrim to the treasury. Both are the federation's acts, not the
   estate's. The handover's notes give the owner the addresses and the `approvals` URL.

**Defaults: the estate pays nothing** (spec 460 §0d). Unless the declaration says otherwise:

- the first configuration gets a daily cap of **1000 APrim**;
- the allowance stays **0**, so the treasury can spend nothing even after the federation funds it;
- there are **no rules**, so no one is covered.

The estate chooses in its declaration (`estates/<id>.estate.json`), in whole APrim:

```json
"estateServices": { "dailyCap": "1000", "limit": "5000",
                    "rules": [{ "id": "email-verified", "badge": "email-verified", "limit": "100", "kinds": ["naming", "ai-tokens", "kms"] }] }
```

Any amount the declaration does not state is **left as it is on chain**. A re-run never undoes a cap or allowance the
estate raised itself, with `scripts/estate-treasury.mts --limit …` or its Treasuries page. To change one, declare it
and re-run the build, or use §7a.

## 8. Demo people, and proving the estate works

```
CHAIN_APP_TOKEN=<token> npx tsx scripts/provision-estate-personas.mts --estate <estate>
```

Writes `demo/personas.<estate>.json` (0600, gitignored — it holds custodian keys); the same JSON is
`DEMO_PERSONA_KEYS` on the Home (**merge, never replace**, if the Home already has a roster). A demo person's agent
is never also their organization's.

The roster is read only when the Home also has **`DEMO_PERSONAS_ENABLED=true`** (spec 448 rule 3; exactly `true`,
untrimmed — keys alone enable nothing). Both demo settings are the **estate declaration's** (spec 448 §D):
`estates/<id>.estate.json` declares `"stage": "development"` and `"homeSettings": {"DEMO_PERSONAS_ENABLED": "true",
"DEMO_PERSONA_SYSTEM_SIGNING": "true"}` — every existing estate and every one-click estate does — and the builder writes
them to the Home; never set them by hand. An estate that will hold real people declares `"stage": "production"` with
both `"false"`, and `pnpm check:estate-shape` fails a production declaration with either on. With demo people off,
`/connect/demo-personas`, `demo-signin`, `demo-sign`, `persona-sign`, `demo-selves`, `demo-provision` and every persona
branch answer 404 / "not a persona". `demo-signin {as}` signs in as the persona itself or as any agent the persona's
key custodies **on chain** (`isCustodian`, read at sign-in) — a chartered organization, treasury or service agent needs
no roster edit; the roster's `custodies` list is a display hint only. With `DEMO_PERSONA_SYSTEM_SIGNING=true` every
persona signs through `persona-sign`/`demo-sign`; with it off, an entry carrying `"systemRole": true` does not.

Then walk one person through the live Home — headless works: `POST /connect/demo-signin {handle, client_id}` →
open `/you#session=<homeSession>&via=Wallet` → `/vault-key` (check the box, "Sign + activate vault": the click
signs the owner-control proof, provisions the KEK on the tenant, binds) → `/profile` ("Turn on storage" — a
wallet-credential person needs the click; KMS homes self-heal — then first/last name, Save) → `/naming` (buy +
present a `.me` name from the 1000 SHQ treasury birthright). What "working" looks like: `✅ Your vault is live`,
`Saved to your encrypted vault`, `Written on chain under <name>.me`, and `/connect/name-info?name=<name>.me`
returning the person's SA.

A purchase is two signed operations (claim + pay from the treasury, then `setPrimaryName` + records from the
owner). A client closed between them leaves a registered, unpresented name: `scripts/present-estate-names.mts
--estate <estate> --home <home> <handle>=<name>.me` finishes it.

## 8a. An organization that issues its members' credentials (spec 444)

Each step is an agent acting under a signature a person gives at her Home. The persona roster and chain come from §8;
`--deployment` names the chain's `deployments-<chain>.json` in Ring 0's contracts package.

1. **The organization.** A person creates it at her own Home; she is its steward:
   `npx tsx scripts/create-organization-via-home.mts --home <home> --by <steward> --roster demo/personas.<estate>.json
   --deployment <chain> --label <org> --note demo/org.<estate>.json`. Then turn on its storage and delivery planes:
   `HOME_URL=<home> A2A_URL=<runtime> npx tsx scripts/enable-interactions-at.mts <steward> <org-address>`.
2. **Its issuing key and facet.** The key service creates one P-256 key in the estate's tenant with purpose
   `issuer-key:<org>`, and a dedicated issuance caller carries `ES256_ISSUE_SHA256` only for the approved key.
   The estate Connect service uses its [own issuance caller](estate-issue-caller.md). The
   steward signs the organization's issuer facet over that key's public JWK, and the facet is attested on the
   estate's chain — ap-federation's `scripts/publish-issuer-facet.mts`. The organization keeps the facet as a vault
   record: `HOME_URL=<home> A2A_URL=<runtime> npx tsx scripts/put-issuer-facet.mts <steward> <org> <facet.json>`
   (`{ type: 'ap.issuer-facet.v1', keyId, akcsKeyId, credentialType, claimSchema, vcSize, issuer, attestation }`).
   Bind `CREDENTIAL_EVIDENCE` to the [external credential evidence authority](credential-evidence.md) and verify the tenant, caller and approved order grant.
3. **Its playbook.** `ARCHETYPE=org-issuer HOME_URL=<home> npx tsx scripts/assign-org-archetype.mts <steward> <org>` —
   the organization steward's set plus issuing.
4. **A member.** The steward invites (`scripts/run-act-via-home.mts --by <steward> --addressee <org> --tool
   organization.membership.invite --args '{"org":"<org>","invitee":"<member>"}'`); the member's delivery plane must be
   on (`enable-interactions-at.mts <member>`) for the invitation to reach her inbox. She joins:
   `HOME_URL=<home> npx tsx scripts/join-org-via-home.mts <member> <org>` (the Join chip, headless; `OFFER_JSON` carries
   the organization's side of the membership credential to countersign).
5. **Her request.** Her agent asks for the credential, naming the public half of her device key:
   `scripts/run-act-via-home.mts --by <member> --tool credential.request --args '{"org":"<org>"}'`. Her device key is a
   P-256 key the key service holds for her (purpose `device-key:<handle>`), recorded in her vault as
   `credential.device-key:<thumbprint>` with its `publicJwk`.
6. **The issuance.** `scripts/run-act-via-home.mts --by <steward> --addressee <org> --tool credential.issue --args
   '{"org":"<org>","member":"<member>","claims":{"age":"0000021"}}'`. The steward signs the organization's mandate;
   the credential lands in her vault, the organization's vouch lands in its own vault, and the federation's scheduled
   projector anchors the organization's live-credential row once it holds the organization's vault credential
   (`issue-self-host-vault-credentials.mts`, see `DEPLOYER.md`).

A person's own treasury that she pays dues from is linked to her in her own records, unnamed:
`HOME_URL=<home> npx tsx scripts/link-own-agent.mts <handle> <treasury-address>`.

## 8b. The live gates' fixture (a one-click estate)

The live gates (`scripts/live-gates.json`) read WHO plays each role from a fixture (`scripts/fixture.mts`). A test
estate's fixture is made by one command, never by hand — it charters what is missing through each demo person's own Ask
(signed at the Home), declares each agent's type on the town's chain, funds the steward's treasury with the town's demo
USDC, probes that a payment with no payer parks, and writes the file:

```
git show origin/estate/<estate>:estates/<estate>.estate.json > estates/<estate>.estate.json   # never commit it
E2E_CLAIMED_FILE=/tmp/<estate>.claimed ESTATE_HOME=https://<estate>-home.vercel.app \
  npx playwright test -c tests/e2e-new-estate/playwright.config.ts                           # the name maya claims
TOWN_DESCRIPTOR_URL=https://<town>-town-agent.<sub>.workers.dev/.well-known/ap-town.json TOWN_DESCRIPTOR_SIGNER=0x… \
  npx tsx scripts/provision-gate-fixture.mts --estate <estate> --claimed /tmp/<estate>.claimed --out /tmp/<estate>.fixture.json
```

It prints the gates' environment (`FIXTURE_JSON`, `HOME_URL`, `A2A_URL`, `HOME_MCP_URL`, `MCP_URL`, and `A2A_ENDPOINT` /
`TARGET` from the claimed name; the same under `$env` in the file). Then, with those exported and
`LIVE_GATES_PACE_MS=5000`: `npx tsx scripts/live-gates-runner.mts --only <gate,…>`. Delete the declaration before
running unit tests.

What it makes: `treasuries.own` (the steward's birthright treasury — ONE: a second, nameless treasury cannot carry the
primary-payer mark, so every payment would ask which account), `treasuries.payee` (the payee owner's), `org` = `workspace`
(an organization the steward charters, deployed nameless), all by address. Everything else is `null`, and a fixture
whose `home` is not Faithnet's never inherits a Faithnet agent (`scripts/fixture.mts` `foreignBase`): a gate that needs
a role the estate does not hold skips by name. Re-running it is safe; what exists is kept.

## 9. What to check before calling it done

| Check | Expect |
| --- | --- |
| `GET <vault>/custody/vault-key/server-info` | the estate's vault id and delegate |
| `curl <home>/connect/inbox` with a demo session | an inbox, not `vault_key_unauthorized` / `[agentic-kms] …` |
| town Pulse | the estate's heartbeat under ITS id, its own census |
| sign out from the Home | ends on the Home's own origin |
| `ap-town pnpm check` | `check:town`, `check:no-estate-binding` green with the new row |
| an issuing organization (§8a) | `credential.issue` answers `issued: true, delivered: true`; the member's vault lists `credential.anonymous:<digest>` |

## Where things are recorded

`DEPLOYER.md` (the map: who deploys what, under which names) · `.estate-<estate>.local` and
`.akcs-<estate>-ceremony.local.json` (never committed) · `demo/personas.<estate>.json` (never committed) ·
ap-town `towns/<chain>/town.yaml` (the public facts).
