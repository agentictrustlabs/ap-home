# agent-runtime

**The estate's agent runtime: where a Home session or an agent's wire becomes bounded authority.**

A Cloudflare Worker, deployed once per estate (`demo-a2a-faithnet` for faithnet at `a2a.faithnet.io`, `imb-runtime` for
imbnet at `a2a.impact-agent.io`). Every person, organization and service agent of the estate is served here, each under
its own host and its own Durable Objects.

## What it does

- **The harness.** `POST /harness/ask` turns words into an intent, resolves parties in the asker's private tier, plans,
  and answers with one of `answer` · `authority_required` · `prompt` · `done`. An act runs only under a mandate the
  acting principal signed, bound to the intent's digest and verified per step on chain; reads run no gate.
- **The A2A door.** `POST /api/a2a` serves A2A 1.0: a conversation is answered by the harness, a delegated task by the
  agent's own task object under the sender's verified grant. A message is never authority.
- **The agent's serving plane.** Per agent: a task object (runs, triggers, progress) and an interactions object
  (inbox, topics, applications, invitations). The records live in the owner's vault; Durable Object storage is
  ordering, cursors and caches.
- **Treasuries and payments.** Payments redeem a mandate from the payer's treasury; standing wires derive a child
  mandate per payment; both parties receive a receipt.
- **Anonymous credentials.** `credential.request` (a member asks her organization, through her own agent, naming the
  public half of her device key) and `credential.issue` (the organization's act under its steward's mandate: roster →
  issuer facet → the key service's issuing key → a record without the claims → a vouch on its live-credential row →
  delivery into the member's vault by her own grant).
- **Routed asks.** An ask carried to another host carries the app delegation it was admitted under, or a pairwise
  asker when the target's card declares one — never the person's Home session.
- **Runtimes of its own.** A member's runtime is woken when a message is admitted, paired by a single-use code, and
  continues its own parked run under a chain derived from a standing grant.

## The mailbox challenge (spec 465 §6.3 rule 2)

A private Worker makes, mails and checks the sign-in code, and signs a receipt
(`MailboxChallengeReceiptV1`, `apps/shared/src/mailbox-receipt.ts`) for a correct one. The Home binds it as
`MAILBOX_CHALLENGE` and then never holds the expected code. No estate is configured for it: the block below is an
example and is in no wrangler file.

```toml
# name = "<estate>-mailbox-challenge"
# main = "src/evidence/mailbox-challenge-worker.ts"
# compatibility_date = "2026-09-01"
# compatibility_flags = ["nodejs_compat"]
# workers_dev = false
# preview_urls = false
# routes = []                              # service binding only
#
# [[send_email]]
# name = "SEND_EMAIL"                      # the mail credential lives here, not on the Home
#
# [[durable_objects.bindings]]
# name = "MAILBOX_CHALLENGES"
# class_name = "MailboxChallengeDO"        # one object per address commitment
# [[durable_objects.bindings]]
# name = "MAILBOX_RECEIPTS"
# class_name = "MailboxReceiptLedgerDO"    # one object per receipt jti
# [[migrations]]
# tag = "v1"
# new_classes = ["MailboxChallengeDO", "MailboxReceiptLedgerDO"]
#
# [vars]
# EMAIL_FROM = "<sender on a zone onboarded to Email Sending>"
# MAIL_BRAND = "<the name the mail is signed with>"
# MAILBOX_ESTATE = "<estate id>"
# MAILBOX_ORIGIN = "https://<the Home's origin>"
# MAILBOX_AUDIENCE = "<the estate's issuance audience>"
# MAILBOX_RECEIPT_JWK = '{"kty":"EC","crv":"P-256","x":"…","y":"…"}'   # public; every consumer pins the same value
# MAILBOX_RECEIPT_SIGNER = "worker-key"    # or "key-service"
#
# Secrets: MAILBOX_COMMITMENT_KEY (32 random bytes, base64url) and, for worker-key, MAILBOX_RECEIPT_PRIVATE_JWK.
# For key-service: AKCS_BASE_URL, AKCS_TENANT_ID, AKCS_MAILBOX_TOKEN, AKCS_MAILBOX_KEY_ID and a MAILBOX_EVIDENCE
# service binding. The key service has no rule for this record yet, so worker-key is the one that works today.
#
# On the Home's Worker:
# [[services]]
# binding = "MAILBOX_CHALLENGE"
# service = "<estate>-mailbox-challenge"
# plus vars MAILBOX_RECEIPT_JWK, MAILBOX_RECEIPT_ESTATE, MAILBOX_RECEIPT_ORIGIN, MAILBOX_RECEIPT_AUDIENCE.
```

## The estate's issuance chain (Ring 0 spec 465 §6.2.3)

An estate credential is signed only under a chain of two delegations: the issuer
agent's standing wire to an approver key, approved on chain once, and the
approver's child for one credential, valid 300 seconds and used once. Four
parties check it, each with its own pins and its own reads. None of them is the
estate runtime.

| Party | Where | Entry |
| --- | --- | --- |
| Standing wire ceremony | operator's console, once | `src/evidence/issuance-standing.ts` `buildIssuanceStanding` |
| Approver | private Worker, bound only by the authority | `src/evidence/estate-approver-worker.ts`, `wrangler.estate-approver.toml` |
| Authority (policy) | private Worker, bound only by the runtime as `ESTATE_CREDENTIAL_EVIDENCE` | `src/evidence/estate-authority-worker.ts`, `wrangler.estate-authority.toml` |
| Estate station | a process on the operator's host, loopback port 8791 | `src/evidence/estate-server.ts` over `estate-evidence-broker.ts` |
| Estate station, publication | a second process on the operator's host, loopback port 8799 | `src/evidence/estate-publication-server.ts` over `estate-publication-broker.ts` |

The station signs the issuance evidence with the host's managed key and asks the
key service for the issuing signature itself, with a 30-second token from the
estate's own exchange. The runtime gets back a signature over one credential
and holds no caller for the estate's keys. Both wrangler files are templates:
an estate's release replaces each `replace-` name. Without the
`ESTATE_CREDENTIAL_EVIDENCE` binding the runtime behaves as before.

The publication process signs the estate's three status lists and its status
revision for the vault's clock, and an accreditor's status list for a
configured entry. The approver's key is on the shared key service. Every
binding, variable, secret and host file is listed in
[Where each signature is made](../../docs/runbooks/connect-credential-acts.md#where-each-signature-is-made).

## Deploy: the vault goes first

This runtime reads every owner's Library index through the vault's catalog door (`get_catalog_records` /
`catalog_commit`; see `docs/design/library-paged-catalog.md`). **Deploy `apps/vault` first.** Against a vault without
the door, every owner's Library read and save fails closed. Both deploy routes check this before anything is uploaded:

- `pnpm --filter @ap-home/agent-runtime run deploy -- --env <name>` (`scripts/deploy.mts`)
- a bare `wrangler deploy --env faithnet|impact-agent` (wrangler.toml `build.command`)

Each one asks the environment's vault (`MCP_URL`) for `/health` and refuses unless the answer names
`catalogDoor: ap.catalog.paged.v2`. To skip the check knowingly, set `VAULT_PREFLIGHT_ACK=deploy-without-catalog-door`.
The check does not cover a deploy to a new environment that has no `[env.<name>.build]`.

## Run it

```bash
pnpm --filter @ap-home/agent-runtime typecheck && pnpm --filter @ap-home/agent-runtime test
wrangler deploy --env <estate>      # faithnet | impact-agent, from this directory
```

Vars are under `[env.<estate>.vars]` in `wrangler.toml`; secrets are set once per estate (`scripts/set-estate-secrets.sh`).
`CLAUDE.md` is the map of the source; `docs/architecture/harness-architecture-diagrams.md` explains the run.
