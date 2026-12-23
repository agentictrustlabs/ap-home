# The private credential holder

The signed-in person uses the [Home credential ceremony](federated-home-credentials.md).
The holder service checks their current authority before it opens a mailbox,
requests an issuer signature or presents a fact. A mailbox connection, a
credential and permission to spend are separate decisions.

## Install the binding

Create a private Worker with `createFederatedHolderBinding(config)` from
`apps/agent-runtime/src/federated-holder.ts`. Bind its fetch handler to
`FEDERATED_HOLDER` on the estate runtime. Grant access only to the runtime’s
credential ceremony. Keep public routes, previews and workers.dev disabled.
The `holder.internal` addresses are service binding destinations. Do not
publish them in DNS or expose them as model tools.

Use the deployment’s exact estate ID, allowed Home HTTPS origin and lowercase
Connect account address for `scope`. Set `issuers.EmailVerified` to the approved lowercase issuer address.
A holder that supports naming also needs a distinct `issuers.NameRegistered`.
The authenticated session origin must match both the holder’s site and the
runtime’s `FEDERATED_HOME_ORIGIN`. Studio pins the same HTTPS origin in both.
An alias links to this Home without forwarding tokens or credentials. Keep the
custodian, issuer readers, sponsor ledger and verifier policy outside the
request. All holder deadlines are Unix milliseconds except the EstateCredits
challenge and payment expiry, which are Unix seconds.

## Email-only Worker

Use `apps/agent-runtime/wrangler.federated-holder.toml` as a private deployment
template. Supply `HOLDER_SITE` as JSON with exactly `estate`, `origin`,
`audience` (Connect), `chainId` (the estate chain number) and `emailIssuer`
(the approved Commons agent address). Replace the split service placeholders
with the estate's separately authorized private service names. Bind the resulting
Worker to the runtime as `FEDERATED_HOLDER`.

The RPC contracts are in `src/federated-holder-worker.ts` under the runtime.
Only `HOLDER_SESSION` receives the bearer. It returns a verified session for
this exact origin. `HOLDER_CUSTODY` rechecks the principal on the estate chain,
`HOLDER_POLICY` verifies consent and delegation, and `HOLDER_MAILBOX` owns
the narrow vault grant. `HOLDER_SIGNER` requests a one-use operation proof
from external custody. `HOLDER_EVIDENCE` verifies the proof independently.
Federation consumes it when it resolves the exact connection. Keep each
binding separate and reject an unavailable or expired dependency.

## Authority and private state

- `verifySession` verifies the Home session signature, audience, origin, expiry
  and revocation. Return only the custody-grade principal in `HolderPrincipal`.
  `hasCustody` checks the credential against the current Smart Agent custody
  policy on the authenticated chain. An app key, ask wire or demo identity
  cannot satisfy these checks.
- `authorize` checks the live delegated authority and independent evidence of
  the person’s specific consent to this operation. Check the private ceremony
  state, challenge or offer reference, allowed evidence, purpose and exact
  price, beneficiary, payer and deadline where applicable. Verify the payment
  mandate, current limits and rule before authorizing any cost. Return
  `credentialDigestOf(intent)` with the consent and delegation digests and
  the decision expiry. Keep the opening intent and its digest private. Never
  log session tokens, addresses, proof requests, offers or mailbox hashes.
- Give the holder service its own encrypted vault grant restricted to
  `credential.federated:mailbox` for the exact subject and estate. Keep the
  grant separate from the runtime’s `credential.federated:home` grant. The
  storage adapter implements atomic compare-and-set by owner, key and
  revision. Revision zero means absent. A failed read throws. The first open
  stores the private address and three independent random references. Same
  address retries within one hour reuse the version. Changes and expiry create
  a new version. Delivery must resolve the exact still-active version and
  refuse superseded versions. Delete expired address material according to
  the private mailbox retention policy.

## Private operations

| POST path | Required checks and result |
| --- | --- |
| `/mailbox-status` | Check the holder’s authorized `mailbox-status` intent for the exact pending references. Return only whether they have expired, been removed or been superseded. |
| `/open` | Require an authorized `open` intent. A restart includes the prior references in `previous` and must recheck them before replacing expired state. Return opaque references only after persistence. |
| `/proof` | Bind email actions to the current private record, naming actions to the finalized order, and every action to its issuer, purpose, challenge or reference, nonce and expiry. |
| `/authorize` | Confirm the immutable quote, the scoped verifier grant and consent to the mailbox-control predicate with no retention. |
| `/present` | Repeat those checks, confirm the exact held credential and its current standing, then issue a one-use private presentation reference. |
| `/approve-badge` | Check the exact transaction digest, account, approved verifier, credits contract, policy, nonce, expiry and consent. Return only the presentation reference and transaction digest. |

The external custodian signs a typed `HolderProofRequest`. The independent
`verify` adapter validates that exact signature against the current holder
key without consuming the nonce. The federation issuer separately verifies
the signature, grant, consent, connection, action and expiry, derives its own
rate-limit keys and consumes the nonce atomically. The proof deadline is at
most 30 seconds. The longer-lived mailbox binding stays stable across the
send, confirmation and recovery calls. No code travels to the signer.

For protected naming, `naming.readQuote` reads the operator’s authoritative
order. It supplies a stable pairwise holder reference and request validity
interval. A settled order is needed for the naming issuer. `verifyGrant`
checks the current verifier accreditation before `verifyHeld` reads the
accepted credential and checks status. `present` binds its one-use handle to
the exact quote, private sponsor terms, audience and approved predicate.
The sponsor validates that binding and independently enforces its limits.

For accredited estate payments, pin the badge policy, credits contract and
gate account. Compose `badge.paymentDigest` with the Home chain’s
`paymentDomain`, `PAYMENT_TYPES` and `paymentFromWire` in
`apps/home/src/lib/estate-services.ts`. Use the Home chain for the EIP-712
domain even when the service executes on another chain. `badge.verifyGrant`
checks the verifier’s current grant. `badge.approve` binds a presentation to
this subject’s pairwise recipient, the approved verifier and the exact
transaction. The private badge gate consumes it once. Both presentation
ports must enforce the supplied `expiresAt` and recheck current authority
when a handle is used.

Run `pnpm --filter @ap-home/agent-runtime test -- test/federated-holder.test.ts`
for the offline authorization, recovery, presentation and payment checks.
