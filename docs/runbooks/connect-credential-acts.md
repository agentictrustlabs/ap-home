# Issue an Estate Membership credential

Use the Connect service agent as issuer and the person as holder. The
membership record belongs in the person's private vault. The federation
email record and issuer stay independent. A mailbox code proves a different
fact from an accepted connection on an estate.

## Register public keys for a hosted estate using direct signing

Use this path for step 3 when the estate already has its own JOSE, SD-JWT and revision keys in the shared key service. Use the approved estate request and the signed town descriptor. The estate's existing issuer caller must be limited to status signing. Leave the listener pins unset during this step.

```sh
pnpm exec tsx scripts/estate-oneclick/run.mts --request <approved-request.json> --only issuer --direct --dry-run
```

Review the Connect address and chain before removing `--dry-run`. The live command checks the tenant and key purposes, declares Connect a service, anchors both signed public keys and deploys the runtime in vault mode. The runtime receives no signing token. Verify the Home DID against the chain. Continue with the scoped storage binding and accreditation steps. Status publication and issuance require the operator's own approved configuration.

## First installation with direct signing

For an estate that has never used a station, use the following sequence after registering its facets and scoped storage. Keep existing deployments on the migration path with `signing-route --to direct` or `--to station`. Preview each step with `--dry-run` before applying it.

1. Supply the operator's public pins through `ESTATE_ISSUER_PINS_FILE`. Include the shared release service, this estate's tenant and publication keys, and both evidence settings. Omit the two station VPC service IDs. The release service has its own VPC ID.
2. Complete the town's accreditation ceremony for the exported types. Verify the current root and link, the resolver and the publication term on the town's chain. Replace every stand-in with its verified value and remove its placeholder marker.
3. Run `release-signer`, `issuance-approver`, `issuance-standing` and `issuance-signer --out <operator-directory>` as separate `--only` steps. The standing step needs authorization to approve the wire on chain. Check each existing estate's release row before installing the new one. Have the key service operator verify tenant scope and the release operator confirm the row is active.
4. Run `--only signing-route --to direct --initial`. This updates only the issuance record. It checks the local signer, release row and standing record. It refuses an existing vault host, publisher, authority or approver configuration. It cannot confirm that the operator has reloaded the shared service.
5. Run `issuer-host` then `issuance-workers`. Confirm the vault and authority use the same private signer. Verify the mailbox, independent observer and reader bindings before enrollment. Continue with `issuer-enrol` and the founding credential described below.

## A new estate, in order

From nothing to the first issued credential. Builder steps run from the
operator's checkout, one at a time, each first with `--dry-run`:

```
ESTATE_ISSUER_PINS_FILE=<pins.json> npx tsx scripts/estate-oneclick/run.mts --request <approved request.json> --only <step> [--dry-run]
```

A dry run writes nothing, sends nothing and prints every file and command a
real run would make. The request file is the approved one: the key service
confirms the tenant against it. A real run needs the Cloudflare token and
account of the estate and an `az` sign-in as the key service's operator. The
pins file holds public values only and stays outside the repository. A pin
listed under its `placeholders` is a stand-in: a dry run shows it and a real
run of a step that uses it stops.

| # | Step | Who | What it changes | Check |
|---|---|---|---|---|
| 1 | Build the estate (`estate:new`, the one-click list) | Builder | The estate's Workers, agents, tenant on the shared key service | `pnpm check:estate-shape` |
| 2 | Make the three P-256 keys in tenant `<id>-issuer-v1` on the isolated listener. Write their ids and public keys to the pins file under `publication.keys` | Operator, on the operator host | Three keys on the listener | The listener returns each public key |
| 3 | `--only issuer` | Builder | Town chain: the Connect agent declared a service, two facets signed and anchored. Declaration and runtime `ISSUER` with status mode `vault`. Runtime deployed. No key or caller on the shared key service | `https://<home>/a/<agent>/did.json` lists both keys |
| 3a | `--only issuer-vault-key` | Builder | The issuer agent's storage: one envelope key for it in the estate's tenant (made by the vault) and one binding in the estate vault for `vault:credential.status:*`, `vault:credential.publication:*` and `vault:credential.issued:*`, 90 days. Two signatures by the agent's custodian through the key service. Needs the vault deployed | `GET <vault>/custody/vault-key/is-bound?owner=<agent>` says `bound: true` with those three. A second run changes nothing. Without it every issuer act answers `membership_issue_refused` |
| 4 | `--only types-export > types.json` | Builder | Nothing | One row per credential type, each with a 32-byte digest |
| 5 | Accreditation ceremony with `types.json`. Put the UID and root digest in the pins file | Town operator, then estate operator (Studio's `createConnectAccreditor`) | Town chain: the accreditation and its grant | The UID resolves on the town chain |
| 6 | `--only issuance-approver` | Builder | Shared key service: key `<id>-issuance-approver` and a caller with that purpose and `EIP712` only. Its token in the custody file. `estates/<id>.issuance.json` | A second run creates nothing |
| 7 | `--only issuance-standing` | Builder | `estates/<id>.issuance.json` gains the wire. Town chain: one `approveDigest` from the issuer agent | The step reads the digest as approved and prints the expiry. A second run sends nothing until 7 days remain |
| 8 | Create the two private network services to the operator host (issue 8791, publication 8799). Put their ids in the pins file | Operator | Cloudflare private network services | Each id is a UUID in the account |
| 9 | `--only issuer-host` | Builder | Vault and runtime settings, tokens as secrets, the private Worker `<id>-membership-trust` (bound to the town's accreditation resolver), then the vault and the runtime deployed | The step ends `done` |
| 10 | `--only mailbox-challenge` | Builder | Worker `<id>-mailbox-challenge` with its receipt key as a secret. Receipt pins on vault, runtime and Home. The Home release variable `ESTATE_EMAIL_CREDENTIAL = true` declared (an explicit `false` is kept) and set on the Home. All three deployed | A second run changes nothing. `POST /connect/estate-credentials` answers `emailOffered: true` |
| 11 | `--only issuance-workers` | Builder | Workers `<id>-issuance-approver` then `<id>-issuance-authority`, their secrets, the runtime's `ESTATE_CREDENTIAL_EVIDENCE` binding and `CREDENTIAL_EVIDENCE` secret. Runtime deployed | The step ends `done` |
| 12 | `--only issuer-pins > host.json` | Builder | Nothing | No value in angle brackets other than the operator's own |
| 13 | Install the estate station: `authority.json`, `callers.json`, `publication.json`, `publication-callers.json` from `host.json`, then start both processes | Operator, on the operator host | The two processes on the operator host | Each process answers its health route |
| 13a | Register the status predicate (the `predicate` in the pins file) as a `bytes32` term in the town's ontology registry (`OntologyTermRegistry.registerTerm`, by its governor). Once per town | Town operator | Town chain: one term | `isActive(predicate)` is true on the registry the profile resolver names (`ONTOLOGY()`). Until then every commitment reverts and `issuer-enrol` says so |
| 14 | `--only issuer-enrol` | Builder | Enrolment at sequence 1 | `enrolled`. `pending` means run it again. It reads the town chain first and waits, with the reason, when the issuer agent has no profile or the predicate is not registered |
| 15 | The first resident connects at the Home | A person | The first credential: issued through the authority, approver and station, kept in her vault | She sees the membership credential in her Home |
| 16 | `--only issuer-founded` | Builder | Nothing | The issuer is founded and its lists are published for the current sequence |

Steps 2, 5, 8, 13, 13a and 15 are outside the builder. Steps 4, 12 and 16 change nothing.

### An estate that is already live

A builder deploy replaces a Worker's settings with the estate's block. Anything bound on the live Worker and absent
from the block is removed. Before the first step that deploys:

- Declare what earlier credential releases bound, under `releaseBindings` in `estates/<id>.estate.json`: the
  runtime's variables and service bindings, and the Home's variables. Run `--only release-bindings`. It writes them
  into the runtime's block and deploys nothing. No runtime deploy runs while the block lacks one, and
  `pnpm check:estate-shape` holds the block to the declaration.
- The Home's public build inputs are recorded in `estates/<id>.home-build.json`. A Home build that would drop or
  change a recorded input stops. Run the Home step without `ESTATE_FUNDER_PRIVATE_KEY` in the environment unless the
  record says the demo roster is on.
- Run one step at a time with `--only`. A run without it redeploys all four Workers when the blocks changed.

## What provisioning sets up

1. Register the Connect facets and use the [publication runbook](issuer-publication.md)
   to install the private publisher. Enroll the authenticated empty inventory
   at sequence 1 and confirm the finalized resolver commitment. An empty
   bootstrap response alone cannot authorize issuance.
2. Run Studio's `createConnectAccreditor` on the estate operator after the
   town accreditation. Pin the membership definition digest to the same
   origin, town and estate. The final grant permits only `attest`.
3. Mount `createEstateBadgeApprover` from
   `apps/agent-runtime/src/evidence/estate-approver.ts` on the independent
   issuer's private `POST /v1/credential-issue-grants` endpoint. Bind
   `readConnection` to current accepted estate membership and an unexpired
   custody session. Supply the independently prepared badge, exact status
   reservation and live facet via `readApprovedBadge`. Recheck the full
   accreditation and retrieve the same digest-bound mandate on every read.
   A grant source controlled by the requesting runtime is ineligible.
4. Install the estate station on the operator's host and the authority and
   approver Workers. See [Where each signature is made](#where-each-signature-is-made).
   Keep the status, holder, issuer and runtime callers separate.

## Issue and publish

Use `createIssuerStatusActs` from `apps/vault/src/credential-status-acts.ts`
inside the private issuer harness. The act receives the issuer vault, two
pinned facet key IDs in JOSE then SD-JWT order, live authorization readers,
journal finality reader and observer. The issuing service retains an opaque
operation digest for retries. Never put a member identifier into a public list.

- Call `reserve(operation, policyDigest)`. Retain both returned slots. Use
  the JOSE slot index for both W3C suspension and revocation entries. The
  second facet has an independent index.
- Build the Open Badge. Set the policy suite and JWT type to `vc+jwt`.
  The P-256 signing facet uses `es256-vc-jose`. The envelope credential type
  is `OpenBadgeCredential`. The achievement and accreditation use
  `urn:ap:EstateMembership` and the pinned definition. Any policy change
  requires new policy pins.
- Call `signApprovedEstateBadge(credentialIssuerDeps(env), order, credential, facet)`
  from `apps/agent-runtime/src/estate-badge-issue.ts` after checking that
  dependencies are configured. Order kind is `estate-membership`. Send
  the Connect address, member address, key IDs, semantic credential type and
  operation digest. The authority reconstructs the approved bytes. The key
  service signs only a matching input.
- Record the issuer's `ap.issuance.v1` receipt under
  `credential.issued:<digest>` once. Call `enqueue(operation, origin)` with
  the issuer CAIP-10, canonical credential digest, issuance record digest,
  policy digest, issuance time in seconds and both reserved slots. This is a
  private write into the intake of the current sequence
  (`credential.publication:intake:<sequence>:origin:<digest>`). It moves no
  head, sends no transaction and re-signs no list.
- Call `covers(credentialDigest, slots)` before delivery. It answers only
  when the head's public observation is confirmed and still fresh, the
  slots are inside the range every list covers, and the published lists read
  "valid" there. Any other case leaves delivery pending.

## Silent issuance and the issuer's clock

Issuance is silent in public (Ring 0 spec 465 §6.2.0). Creating a member
credential writes nothing public that is specific to the member or timed to
the issuance. The lists are published with every unused entry reading
"valid", so a new credential is checkable against the lists as they are.

The head moves only in the scheduled act. The host calls
`publication.tick()` at fixed times, whether or not anything was issued or
revoked. Each tick does three things:

1. It finishes an act that was interrupted.
2. Once per period (`periodMs`) it calls `publish(sequence)`. That closes
   the intake of the sequence and replaces the head by one that holds
   everything offered since, with one commitment on chain. With an empty
   intake the head still moves.
3. It asks the independent observer for the current head and confirms the
   read-back (`confirm`, `readConfirmedHead`). This happens on every tick,
   because a retained observation is fresh for at most five minutes.

For a later status change, call `publication.change(command)` with a Core
status command (`suspend`, `reinstate`, or terminal `revoke`). It is
authorized, kept in the intake and applied by the next scheduled act, which
asks for its authority again. A command the act refuses is listed in the
clock's record (`publication.read()`) and must be issued again. Use
`publication.change(command, { urgent: true })` to publish at once. An
urgent publication is a public event at the moment of the change.

Three limits follow from this design:

- An issuer with no credential at all has only its enrollment head. No
  reader admits another empty head (`validIssuerInventory`), so nothing is
  published until the first credential exists. The first publication then
  happens at the first period boundary after the first issuance, and it
  tells the public that somebody joined in that period. Issue the estate
  owner's own credential during enrollment, through the normal Connect
  path. The owner is public already, so that first publication says
  nothing new. The operator status read reports `founded: true` once a
  credential exists. Do not open Connect to other people before that.
- A credential can be delivered only while a confirmed observation is
  fresh. The observer keeps one reading for 110 seconds and its witness is
  valid for 300 seconds. The clock ticks every 120 seconds by default
  (`tickMs`) and refuses a setting of 180 seconds or more, so every tick
  confirms a new reading and consecutive readings overlap by about two
  minutes. The clock verifies a witness once per tick and keeps one verdict
  per reading until it expires. A tick that confirms nothing runs its
  confirmation again 12 seconds later, twice at most, and publishes nothing
  when it does (Ring 0 spec 466). The operator status read reports
  `lastRetry`, `outcomes` (ticks observed, confirmed by a retry, or
  unconfirmed) and `refusals` (a count per fixed word). Choose
  `periodMs` (default one hour) for how often the chain commitment moves.
- While a scheduled act is between its first write and finality, nothing is
  reserved or delivered. Callers retry.

## The harness as built

The issuer's host and its clock run inside the estate's vault Worker (Ring 0
spec 465 §6.2.3). There is no issuer process on the operator's VM.

| Part | Where | What it is |
|---|---|---|
| Host | `EstateMembershipHost` in `apps/vault/src/estate-issuer-worker.ts` | A private entrypoint of the vault Worker. It has no public route. The runtime reaches it by service binding |
| Clock | `IssuerPublicationClock`, same file | A Durable Object alarm that calls `tick()`. It keeps the alarm, the last tick's status and one observer verdict. It holds no record |
| Composition | `apps/vault/src/estate-issuer-composition.ts` | Builds the harness over the issuer's vault and the ports below |
| Pure host | `apps/vault/src/estate-membership-host.ts` | `estateMembershipHost(settings, authority, callerSha256)`, unchanged |

The host runs inside the vault Worker because each act reads and writes
dozens of the issuer's records, and each one passes the vault's own
per-record check under the issuer's external key. A separate Worker would
need a general private record interface into the vault. That would be a
second way in.

The Worker reads the issuer's chain and AP Commons only at a block a
finality service has verified (`apps/vault/src/verified-chain.ts`). Every
contract read names that block by hash. When the finality service has no
verified head the read fails and the act stays pending. Nothing falls back
to the node's latest block.

An issuance calls nobody outside the estate. Only the clock asks the
observer and reads AP Commons. An issuance is delivered under the verdict
the clock last kept, while that verdict is fresh. The observer is told the
issuer, the sequence and the commitment, and nothing else.

Bindings and settings of the vault Worker for the host:

| Name | Kind | Meaning |
|---|---|---|
| `ESTATE_ISSUER_HOST` | var, JSON | The pins: estate, issuer agent, key ids, public key, resolver, predicate, EntryPoint, observer id, the two chain deployment ids, the accreditation anchor and root digest, and the SHA-256 of the three caller tokens. Optional `periodMs` and `tickMs` |
| `ISSUER_CLOCK` | Durable Object | `IssuerPublicationClock`, added by an additive migration |
| `TOWN_FINALITY` | service | The town's finality Worker, `verifiedHead()` |
| `COMMONS_FINALITY_URL` | var | The federation's finality reader, `GET /v1/head` |
| `ISSUER_OBSERVER_URL` | var | The federation's observer, `POST /v1/observe` and `/v1/observation` |
| `MEMBERSHIP_ACCREDITATION` | service | `resolve(question)`, Core's accreditation walk |
| `ISSUER_SENDER` | service | `send({ sender, to, data, nonce })`, the issuer agent's own operation |
| `ISSUER_PLACED` | service | this vault Worker again, by its default `fetch`. Placement moves only that handler; a named entrypoint runs where its caller runs. Bound, each issuer step crosses once and reads its database from beside it (Ring 0 spec 466 L50). |
| `RPC_URL` | secret, already set | The estate's reader for its own chain |
| `COMMONS_RPC_URL` | secret | The estate's reader for AP Commons |
| `ISSUER_ENROLMENT` | var, testing switch | `open` lets the clock run the enrolment. Remove it once the issuer is enrolled |

`stageIssuerHost` in `scripts/estate-oneclick/estate-membership.mts` writes
the vars, the Durable Object, its migration and the three services into the
estate's own vault block. It writes no secret and never the enrolment
switch.

The operator's calls go to the same entrypoint under the operator's own
token (`operatorSha256`): `read`, `enrol` and `change`, or
`POST /v1/estate-issuer/status`, `/enrol` and `/change`. `enrol` publishes
the empty head at sequence 1 once. It answers `pending` until the
commitment is final at a verified head, then `enrolled`. `read` returns
the enrolment state, `founded`, the schedule and the clock's status: the
last tick, the last publication, the last observation and one error word.
`observer_clock_ahead` means the observer dated its witness after this
Worker's clock.

The issuer's vault must be bound to an external key. The host refuses a
vault whose key reference starts with `local-kek:`
(`issuer_vault_key_unauthorized`).

The pure host takes the issuer vault, the readers, the observer, and three
decisions the code never makes:

| Port | Supplied by the operator | Built in |
|---|---|---|
| `acceptMember(connection, custody)` | The member rule: the credential the session was proved by custodies the member's agent on this estate's chain now. It is the custody test of the payment gate and the membership route, read through the operator's own chain reader. There is no roster | `memberCustodyRule`, `custodyReader` |
| `submit({ operation, head, commitment })` | The issuer's transaction for `statusCommitmentCall(profile, head)`. Answers `final` only for the finalized matching commitment. Called by the clock only | `statusSubmission` over `createStatusSubmitter` |
| `observe(head)` | The independent observer's retained receipt digest for this head, or null. Called by the clock only | `retainedObservation`, or `noObserver` |
| `periodMs` | How often the head and its commitment move | `createScheduledPublication`, `publicationClock` |

`submit` reads the chain before anything else. A finalized match is `final`. A match at the latest block waits for
finality. Otherwise it reads its earlier attempt from the issuer vault
(`credential.publication:submission:<operation>`), which is written before the send and names the account nonce the
attempt may use. The sender signs only an operation carrying that nonce, so one attempt cannot execute twice. The same
attempt is handed to the sender again after two minutes. A new attempt starts only when the recorded nonce was consumed
without the commitment appearing, and after three of those nothing more is sent until an operator looks.

`observe` never reads the chain on this host. The submitter reading its own write back is not a witness. Bind
`retainedObservation` to a separately operated observer's `IssuerStatusReadbackV1` for the head and to
`createIssuerStatusReceiptStore`, whose `verifyObserver` authenticates that observer. Until an observer exists, bind
`noObserver`: no publication is ever confirmed, every issuance stays `pending` and no credential is delivered.

Bind the runtime's `ESTATE_MEMBERSHIP_ISSUER` to the estate's vault Worker
with `entrypoint = "EstateMembershipHost"`. The runtime's code does not
change. Give the runtime `ESTATE_MEMBERSHIP_ISSUER_TOKEN`, a caller token
used for nothing else, and pin its SHA-256 as `callerSha256`. The runtime
asks only when the issuer is in vault status mode and the issuing caller
and evidence service are bound. The relay Worker
`apps/agent-runtime/src/estate-membership-worker.ts` and the listener on
`127.0.0.1:8794` are superseded by this binding.

| Path | Body | Answer |
|---|---|---|
| `POST /v1/estate-membership/open` | `member`, `custody`, `operation`, `observedAt`, `expiresAt` | `open` with the kept connection and both slots, or the state of the issuance already in flight |
| `POST /v1/estate-membership/record` | `operation`, `credential` | `pending`, or `delivered` with the credential |
| `POST /v1/estate-membership/advance` | `operation` | The same |

One issuance is in flight per member. The first observation of a connection
is kept; a retry receives the same operation, slots and times. A new one
replaces it only after its evidence aged out unsigned or its credential
expired. The credential id is fixed by the operation, so the runtime, the
harness and the approver derive one document.

`custody` is the credential the session was proved by, as the chain names it: `{ kind: 'eoa', address }` or
`{ kind: 'passkey', digest }`. It is public on chain and proves nothing by being named. The harness keeps it with the
first observation so the approver can read the same credential again.

The approver reads the same entrypoint under its own token (`approverSha256`): `kept(operation)`,
asked once per approval. `estateMembershipApprover(host, ports)` binds `readApprovedBadge` to the badge in that answer
with the facet the approver resolved itself, and `readConnection` to the kept observation plus the approver's own
custody read of the kept credential now. Under the member rule acceptance is custody, so one read answers both. The
caller pin, authority configuration, accreditation read and signed mandate remain the operator's ports. Both reads
answer null once the credential is signed or the evidence has aged out.

Each approval, and each of the authority's two judgements, takes one verified head and makes every chain read at that
block. It compares the block once more after its last read, before anything is spent or signed (Ring 0 spec 466 L5).
The approver, authority and signer Workers each log one `estate_issue_stages` line per issuance request: the Worker,
whether it answered, and milliseconds by stage name. Stages that run together overlap, so they can add up to more
than the total; `first_delegation` and `second_delegation` include their exit comparison and the mandate's single use.

That a session exists for the named credential is checked where the session is: by the runtime's route before it asks.
The harness and the approver check the chain half themselves.

## The trust reader and the builder

`ESTATE_MEMBERSHIP_TRUST` is the private Worker `apps/agent-runtime/src/estate-membership-trust-worker.ts`. Its pins
are the estate's own `ISSUER`, `BROKER_ISS` and `CHAIN_ID`, and `ESTATE_MEMBERSHIP_TRUST_PINS` with the issuer's
accreditation anchor and the trusted root digest. It answers yes only when the bound `MEMBERSHIP_ACCREDITATION` walk
(Core `resolveAccreditation` over the installation's finalized readers) says `accredited` under that root for
`urn:ap:EstateMembership` and the pinned definition. Without the binding nothing verifies as accredited.

`scripts/estate-oneclick/estate-membership.mts` gives the trust reader's closed configuration, stages the runtime's two
service bindings in the estate's own block and stages the issuer host in the estate's vault block. The builder never copies an
`ESTATE_MEMBERSHIP_*` setting from a sibling estate and never takes one from an override.
The `issuer-host` step writes the trust reader's settings file (`apps/agent-runtime/wrangler.<id>-membership-trust.toml`) and deploys it
before the runtime, which binds it. Its one binding is the town's accreditation resolver, by the service name in the
operator's pins (`accreditationService`). It holds no secret, has no route and no workers.dev host.

The payment gate independently verifies the current credential and the live
issuer path. Charging the treasury still requires the payment mandate.

## The sender, the list publisher and the builder steps

### The issuer agent's sender

`ISSUER_SENDER` on the vault names the estate runtime's private entrypoint
`IssuerSender` (`apps/agent-runtime/src/issuer-sender.ts`). The runtime
already signs every operation of the estate's service agents with their
custodian key in the key service and has the town's paymaster, so the vault
Worker gains no signing caller.

The sender sends one call shape, rebuilt from its own pins and never from
the request: `resolver.setBytes32Property(issuer, predicate, commitment)`,
value 0, from the issuer. Enrolment is the same call with the empty head's
commitment. It refuses any other target, selector, subject, predicate,
sender or trailing byte, a caller without the vault's token, and an account
nonce other than the one the vault recorded. It answers `final` only when
the commitment is read by block hash at a head the town's finality service
verified. It answers `pending` when the outcome is not known.

| Where | Name | Kind | Meaning |
|---|---|---|---|
| runtime | `ISSUER_SENDER` | var, JSON | issuer, chainId, resolver, predicate, entryPoint, townEpoch, callerSha256 |
| runtime | `TOWN_FINALITY` or `TOWN_FINALITY_URL` | service or var | The town's finality service |
| vault | `ISSUER_SENDER` | service | `<estate>-runtime`, `entrypoint = "IssuerSender"` |
| vault | `ISSUER_SENDER_TOKEN` | secret | The vault host's caller token; the runtime pins its SHA-256 |

### The public lists

The vault's clock publishes. Inside each scheduled tick, before the
observer is asked, it compares the set it kept with the journal's final
head. It publishes only when the head moved or the kept set is a day old
(`apps/vault/src/issuer-list-publisher.ts`). An issuance never reaches the
publisher, so the public documents change on the clock only.

The vault signs nothing and holds no key-service token for a list or a
revision. The shared key service signs neither `ES256_STATUS_SHA256` nor
`ES256_STATUS_REVISION_SHA256`. The estate's status keys are in its tenant
`<estate>-issuer-v1` on the isolated listener, which only the operator's
host reaches.

1. The vault builds the three unsigned lists from the issuer's own records.
2. It sends them once to the estate station's publication process
   (`apps/agent-runtime/src/evidence/estate-publication-server.ts`, loopback
   port 8799, reached through the `ESTATE_PUBLICATION` VPC service).
3. That process checks the caller's token by hash, the list inputs against
   its pins, the head's commitment on the town chain at a verified head, its
   hourly ceiling and its ledger, in which the sequence never goes down. It
   gets 30-second workload tokens for the roles `bitstring`, `token` and
   `publication`, asks the listener for the three list signatures, builds
   the revision's signing input itself, signs the revision evidence with the
   host's managed key and asks for the revision signature.
4. It returns four signatures. The vault rebuilds the same bytes, verifies
   every signature against its pinned public keys and keeps the set only
   when all four verify.

The station cannot read the issuer's vault, so it does not check the bits in
the lists. It makes sure a revision is signed only for the sequence the
chain carries.

There is no separate publisher agent in this composition, so no delegation
and no ledger entitlement is consulted. The vault opens the issuer's own
records for the issuer, per record, as it does for the journal. The release
check is: the scheduled act is running, and the journal's final head is the
head being published. `bindIssuerPublication` (another agent publishing under
a grant) is unchanged and is not used here.

The runtime serves the kept bytes at `/issuer/status/...` from the vault's
private entrypoint `IssuerPublicStatus` (`ISSUER_PUBLISHED`). It signs and
reads nothing per request. A list is served with `max-age=60`. The Home
relays it and keeps `no-store` on the revision. A set past its 48 hours is
never served. The DID document is still generated by the runtime from the
chain. With `ISSUER_PUBLISHED` bound, the runtime must hold no status
binding of its own, or it answers `conflicting_publication_bindings`.

## Where each signature is made

| Act | Path | Signing key and key service |
|---|---|---|
| Issue a credential | runtime → authority Worker → approver Worker → estate station authority (operator's host, 8791) | Approver key A, secp256k1, `EIP712`, shared key service. Issuing key, P-256, `ES256_ISSUE_SHA256`, isolated listener |
| Publish the status set | vault clock → estate station publication (operator's host, 8799) | Two list keys and the revision key, P-256, isolated listener |
| Commit the head on chain | vault → runtime entrypoint `IssuerSender` | The issuer agent's custodian key, shared key service |

The approver's key A stays on the shared key service. The approver uses no
workload exchange, no private transport and no evidence token.

### Workers

| Worker | Name | Kind | Meaning |
|---|---|---|---|
| runtime | `ESTATE_CREDENTIAL_EVIDENCE` | service | The authority Worker |
| runtime | `ESTATE_MEMBERSHIP_ISSUER` | service | `<estate>-vault`, `entrypoint = "EstateMembershipHost"` |
| runtime | `ESTATE_MEMBERSHIP_ISSUER_TOKEN` | secret | The runtime's caller token for the issuer host |
| runtime | `ESTATE_MEMBERSHIP_TRUST` | service | `<estate>-membership-trust` |
| runtime | `ISSUER_SENDER` | var, JSON | The sender's pins |
| runtime | `TOWN_FINALITY` | service | The town's finality service |
| runtime | `ISSUER_PUBLISHED` | service | `<estate>-vault`, `entrypoint = "IssuerPublicStatus"` |
| authority | `ESTATE_APPROVER`, `TOWN_FINALITY` | services | The approver Worker and the town's finality service |
| authority | `BROKER_VPC` | VPC service | The estate station authority, port 8791 |
| authority | `BROKER_STATION` | var | `estate` |
| authority | `AUTHORITY_LEDGER` | Durable Object | Mandate uses, spent orders and receipts |
| signer, authority, approver | `SIGNER_CONFIG` / `AUTHORITY_CONFIG` / `ISSUANCE_STANDING` / `ISSUANCE_RESERVED_STANDING` | `apps/agent-runtime/estate-rules/<estate>.<role>.json`, bundled into the Worker | Public pins, one row for each credential type. No size limit; a change is a deploy |
| authority | `UNIVERSAL_SIGNATURE_VALIDATOR`, `TOWN_EPOCH`, `MAILBOX_RECEIPT_*` | vars | Public pins |
| authority | `RPC_URL`, `APPROVER_TOKEN`, `BROKER_CALLER` | secrets | Chain reader, caller token for the approver, caller token for the station (role `issue`) |
| approver | `ESTATE_MEMBERSHIP_HOST`, `MEMBERSHIP_ACCREDITATION`, `TOWN_FINALITY` | services | The issuer host in the vault, the town's accreditation walk and finality |
| approver | `APPROVER_STATE` | Durable Object | Kept children and the receipt ledger |
| approver | `APPROVER_CALLER`, `ISSUER`, `ACCREDITATION`, `UNIVERSAL_SIGNATURE_VALIDATOR`, `TOWN_EPOCH`, `AKCS_BASE_URL`, `AKCS_TENANT_ID`, `AKCS_APPROVER_KEY_ID`, `MAILBOX_RECEIPT_*` | vars | Public pins. `AKCS_BASE_URL` is the shared key service |
| approver | `RPC_URL`, `ESTATE_MEMBERSHIP_HOST_TOKEN`, `AKCS_APPROVER_TOKEN` | secrets | Chain reader, caller token for the issuer host, caller token for key A |
| vault | `ESTATE_ISSUER_HOST`, `COMMONS_FINALITY_URL`, `ISSUER_OBSERVER_URL` | vars | The host's pins and two public origins |
| vault | `ISSUER_CLOCK` | Durable Object | `IssuerPublicationClock` |
| vault | `TOWN_FINALITY`, `MEMBERSHIP_ACCREDITATION` | services | The town's services |
| vault | `ISSUER_SENDER` | service | `<estate>-runtime`, `entrypoint = "IssuerSender"` |
| vault | `ISSUER_SENDER_TOKEN`, `COMMONS_RPC_URL` | secrets | Caller token for the sender, the Commons reader |
| vault | `ESTATE_ISSUER_RECORD` | var, JSON | The issuer record in status mode `vault` (the runtime's `ISSUER` value) |
| vault | `ISSUER_REVISION` | var, JSON | `keyId` and `publicKeyJwk` of the revision key |
| vault | `ESTATE_PUBLICATION` | VPC service | The estate station publication, port 8799 |
| vault | `ESTATE_PUBLICATION_TOKEN` | secret | This vault's caller token for it |

Removed from the vault: `AKCS_ISSUER_TOKEN`, `AKCS_ISSUER_REVISION_TOKEN`,
`REVISION_EVIDENCE`, `REVISION_EVIDENCE_TOKEN`.

### The estate station on the operator's host

Two processes, each run as its own user, each started by systemd with
`--check` first and `--initialize` once. Build both with Node 24:

```sh
cd apps/agent-runtime && node scripts-build-email-broker.mjs <outdir>
```

It writes `<outdir>/estate-server.mjs` and
`<outdir>/estate-publication-server.mjs`, beside `email-server.mjs`,
`broker-lib.mjs` and the `node` binary it ran on.

| | Authority | Publication |
|---|---|---|
| Listener | `127.0.0.1:8791` | `127.0.0.1:8799` |
| Policy directory | `$ESTATE_POLICY_DIR`, default `/etc/ap-estate-authority` | `$ESTATE_PUBLICATION_POLICY_DIR`, default `/etc/ap-estate-publication` |
| Configuration | `$ESTATE_AUTHORITY_FILE`, default `authority.json` | `publication.json` |
| Callers | `callers.json` | `publication-callers.json` |
| Other files | `exchange.token`, `rpc.url` | `exchange.token`, `rpc.url` |
| Ledger | `$ESTATE_LEDGER`, default `/var/lib/ap-estate-authority/authority.db` | `$ESTATE_PUBLICATION_LEDGER`, default `/var/lib/ap-estate-publication/publication.db` |
| Exchange path | `/v1/estate-workload`, role `vc` | `/v1/estate-publication-workload`, roles `bitstring`, `token`, `publication` and the accreditor roles |

Each process has its own `exchange.token`. The key service allows a caller
15 requests a minute and a public-key read counts. The publication process
reads each public key once, retries nothing and runs one publication at a
time.

`authority.json`:

```json
{ "pins": { "baseUrl": "", "estate": "", "chainId": 0, "subject": "", "actor": "", "keyId": "",
    "enforcers": { "delegationManager": "", "digestBinding": "", "allowedMethods": "", "allowedTargets": "", "timestamp": "", "value": "" },
    "types": [{ "credentialType": "", "akcsKeyId": "", "badge": "" }],
    "standing": "", "mailbox": { "publicKeyJwk": {}, "audience": "" },
    "evidence": { "issuer": "", "audience": "", "managed": { "keyUrl": "", "clientId": "", "publicKeyJwk": {} } } },
  "workload": {}, "chain": { "finalityUrl": "", "epoch": "" } }
```

`mailbox` and `chain.epoch` are optional. `callers.json` is
`[{ "role": "issue", "tokenHash": "", "validFrom": 0, "expiresAt": 0 }]`. Both
times are in milliseconds, here and in `publication-callers.json`: the host's
processes compare them with their own clock. `issuer-pins` prints them so.

`publication.json`:

```json
{ "baseUrl": "",
  "pins": { "estate": "", "issuer": "eip155:<chain>:0x…", "homeOrigin": "", "lists": [], "tenantId": "<estate>-issuer-v1",
    "keyId": "", "publicationKeyId": "issuer-publication:<estate>-connect-1", "evidence": { "issuer": "", "audience": "" },
    "chainId": 0, "townEpoch": "", "resolver": "", "predicate": "", "maxPerHour": 6 },
  "keys": { "lists": [{ "akcsKeyId": "", "publicKeyJwk": {} }, { "akcsKeyId": "", "publicKeyJwk": {} }], "revision": { "publicKeyJwk": {} } },
  "managed": { "keyUrl": "", "clientId": "", "publicKeyJwk": {} },
  "workload": {}, "chain": { "finalityUrl": "" },
  "accreditors": { "tenant": "<estate>-accreditors-v1", "maxPerHour": 4, "entries": [{ "account": "eip155:<chain>:0x…", "keyId": "", "role": "" }] } }
```

`keys.lists` is the JOSE facet key then the SD-JWT facet key. `pins.keyId`
is the revision key's id on the listener. `accreditors` is optional and its
`tenant` defaults to `<estate>-accreditors-v1`. `publication-callers.json`
is one to four entries of
`{ "role": "publication" | "accreditor", "tokenHash": "", "validFrom": "", "expiresAt": "" }`.
The builder's `issuer-host` step prints `pins`, `keys` and the vault's
caller entry. `workload` is the shape in
`apps/agent-runtime/src/evidence/email-workload.ts`.

### The publication process's two routes

Both are `POST` with `x-ap-authorization: Bearer <caller token>` and a JSON
body. A refusal is `403 {"error":"publication_refused"}`. An outage is
`503 {"error":"publication_unavailable"}`.

`/v1/estate-publication/publish`, caller role `publication`:

```json
{ "estate": "", "head": { }, "lists": { "revocation": "", "suspension": "", "token": "" } }
```

`head` is the journal's final head. Each list is that list's JWS signing
input, unsigned. The answer holds four base64url signatures of 64 bytes:

```json
{ "lists": { "revocation": "", "suspension": "", "token": "" }, "revision": "" }
```

`/v1/estate-publication/accreditor-list`, caller role `accreditor`:

```json
{ "account": "eip155:<chain>:0x…", "keyId": "", "signingInput": "" }
```

`account` and `keyId` must match one configured entry. `signingInput` is the
list's JWS signing input. The key service requires its `kid` to be
`<issuer DID>#<key purpose>`. The answer is `{ "signature": "" }`, 64 bytes
in base64url, under `ES256_STATUS_SHA256`. The only checks are the caller's
token, the configured entry and the hourly ceiling for that account. The
caller publishes every 12 hours with 48 hours of validity.

### The operator's calls

`POST /ops/estate-issuer/status` and `/ops/estate-issuer/enrol` on the
estate runtime relay to the issuer host with the operator's own bearer token
(`apps/agent-runtime/src/estate-issuer-operator.ts`). The host checks the
token against `operatorSha256`. A status command is not relayed.

### Builder steps

Run one at a time: `run.mts --only <step>`, with `--dry-run` first. None is
part of the one-click list. Each prints what it reads and what it changes.
[A new estate, in order](#a-new-estate-in-order) gives the sequence.

- `issuer`: with the operator's pins, the facets are built over the listener's public keys (`publication.keys`). The shared key service is not asked and the runtime gets no `AKCS_ISSUER_TOKEN`.
- `issuer-vault-key`: the issuer agent's vault key binding, scoped to its own status, publication and issuance records. The issuer host reads and writes them under the issuer agent, and the vault refuses an owner with no binding. Run it again before the printed date.
- `issuer-types`: the facets name every credential type (three on the JOSE facet).
- `issuance-approver`: key A and its caller on the shared key service. Purpose `issuance-approver:<id>`, signing purpose `EIP712` only.
- `issuance-standing`: the standing wire, its pins and the one `approveDigest`. It keeps a wire with more than 7 days left.
- `issuer-host`: status mode `vault`, the vault and runtime settings, the tokens as secrets, the trust reader `<id>-membership-trust` from its generated `wrangler.<id>-membership-trust.toml`, then the vault and the runtime deployed. It refuses facets that are not over the pinned keys.
- `mailbox-challenge`: the mailbox Worker and its P-256 receipt key. The public key is pinned on the vault, runtime, Home and both issuance Workers.
- `issuance-workers`: the approver and authority Workers from `apps/agent-runtime/wrangler.estate-approver.toml` and `wrangler.estate-authority.toml`, written as `wrangler.<id>-issuance-*.toml`, deployed approver first.
- `types-export`: the accreditation `types.json`.
- `issuer-pins`: the `authority.json` and `publication.json` blocks for the operator host.
- `issuer-enrol`: enrolment at sequence 1 through the host's `enrol()`. `pending` means run it again.
- `issuer-founded`: the founding credential check.

The builder makes no issuing key and no status key. Public results are in
`estates/<id>.issuance.json`. Tokens are in the custody file only. A runtime
that already holds a `CREDENTIAL_EVIDENCE` secret from another path keeps it:
pin that caller's digest as `issuance.issuerCallerSha256`.

`run.mts --only issuer-operator --act read` (or `enrol`) prints the host's answer.
