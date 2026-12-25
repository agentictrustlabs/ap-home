# Issue an Estate Membership credential

Use the Connect service agent as issuer and the person as holder. The
membership record belongs in the person's private vault. The federation
email record and issuer stay independent. A mailbox code proves a different
fact from an accepted connection on an estate.

## Provision the estate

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
4. Configure the evidence service and the [issuing caller](estate-issue-caller.md).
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
  fresh. The observer keeps one reading for 180 seconds and its witness is
  valid for 300 seconds. The clock ticks every 120 seconds by default
  (`tickMs`) and refuses a setting of 180 seconds or more. Choose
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

The approver reads the same entrypoint under its own token (`approverSha256`): `kept(operation)` and
`approvedBadge(operation, facet)`. `estateMembershipApprover(host, ports)` binds `readApprovedBadge` to `approvedBadge(operation, facet)`
with the facet the approver resolved itself, and `readConnection` to the kept observation plus the approver's own
custody read of the kept credential now. Under the member rule acceptance is custody, so one read answers both. The
caller pin, authority configuration, accreditation read and signed mandate remain the operator's ports. Both reads
answer null once the credential is signed or the evidence has aged out.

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
`ESTATE_MEMBERSHIP_ISSUER_TOKEN` is a Worker secret the operator sets. Nothing here installs a Worker.

The payment gate independently verifies the current credential and the live
issuer path. Charging the treasury still requires the payment mandate.
