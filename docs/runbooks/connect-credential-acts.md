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
  `credential.issued:<digest>` once. Call
  `initialize(operation, origin, currentSequence)` with the issuer CAIP-10,
  canonical credential digest, issuance record digest, policy digest,
  issuance time in seconds and both reserved slots. For a later change,
  call `change(command, currentSequence)` with a Core status command
  (`suspend`, `reinstate`, or terminal `revoke`). The individual history
  revision and the issuer's publication sequence are separate counters.
- On `publication: pending`, reconcile the returned operation under the
  issuer's existing delegated transaction ceremony. Submit its exact
  zero-value resolver call once. An uncertain transaction must be looked
  up before retry. Call `finalize(operation, head)` after finality and
  retain the independent publication observation. Use `confirm(receiptDigest)`
  and `readConfirmedHead(issuer, receiptDigest)` before treating the
  status as publicly confirmed. A private write alone leaves delivery pending.

## The harness as built

`estateMembershipHost(settings, authority, callerSha256)` in
`scripts/lib/estate-membership-host.mts` runs the steps above on the managed
operator host, beside the publication host. The operator supplies the issuer
vault under its external key, the live authorization and finality readers,
the observer, and three decisions the code never makes:

| Port | Supplied by the operator |
|---|---|
| `acceptMember(connection)` | The estate's roster decision for this member now |
| `submit({ operation, head, commitment })` | The issuer's delegated transaction ceremony for `statusCommitmentCall(profile, head)`. Answers `final` only for the finalized matching commitment |
| `observe(head)` | The independent observer's retained receipt digest for this head, or null |

Mount `endpoint` on the private service behind the runtime's
`ESTATE_MEMBERSHIP_ISSUER` binding. Give the runtime
`ESTATE_MEMBERSHIP_ISSUER_TOKEN`, a caller token used for nothing else, and
pin its SHA-256 as `callerSha256`. The runtime asks only when the issuer is in
vault status mode and the issuing caller and evidence service are bound.

| Path | Body | Answer |
|---|---|---|
| `POST /v1/estate-membership/open` | `member`, `operation`, `observedAt`, `expiresAt` | `open` with the kept connection and both slots, or the state of the issuance already in flight |
| `POST /v1/estate-membership/record` | `operation`, `credential` | `pending`, or `delivered` with the credential |
| `POST /v1/estate-membership/advance` | `operation` | The same |

One issuance is in flight per member. The first observation of a connection
is kept; a retry receives the same operation, slots and times. A new one
replaces it only after its evidence aged out unsigned or its credential
expired. The credential id is fixed by the operation, so the runtime, the
harness and the approver derive one document.

For the approver, bind `readApprovedBadge` to `approvedBadge(operation, facet)`
with the facet the approver resolved itself, and read the fixed observation
for `readConnection` from `connection(operation)`. Acceptance and custody
remain the approver's own reads. Both answer null once the credential is
signed or the evidence has aged out.

The payment gate independently verifies the current credential and the live
issuer path. Charging the treasury still requires the payment mandate.
