# Home credentials and estate payments

After your first or next email sign-in, **Today** checks for Email Verified.
Home also checks when you link an email in **Security → Sign-in**. You can
always open **Credentials** to check status. If you’re on a named subdomain,
follow the link to the estate’s credential page and sign in there if asked.

When the credential is missing, choose **Use a saved email** or enter an address.
Choose **Send one code** to share it with the federation. Enter the eight digits
from the federation email and choose **Verify, connect and save**. Your agent
checks the signed receipt, issuer and credential status before it connects
the mailbox and saves the credential in your vault. The six-digit Home code
only opens your Home. Your address stays out of the portable credential.

Home keeps one Email Verified credential per agent. Adding a second sign-in
address leaves a pending request tied to the original mailbox. Opening Home
doesn’t send mail or replace a saved credential. Disconnecting the mailbox
keeps your sign-in methods and your credential.

With protected sponsorship enabled, the person can request a quote for a
`.me` name. The confirmation identifies the payer, beneficiary, verifier,
price and deadline. Consent covers only the mailbox-control predicate for this
purchase, with no retention. The holder agent records a pending purchase before
settlement. If the reply is lost, **Resume without paying again** asks for the
outcome of that operation. A second payment and a substitute label are refused.
A settled operation lets the holder accept **Name Registered** after the issuer
and holder have checked the owner, epoch and cross-chain binding. A name that
points to the agent can still have a different owner.

The person’s vault holds the accepted credentials and recovery state together
under `vault:credential.federated:home`. Older interactions grants need the holder
to re-enable storage. The existing vault object serializes changes and checks
the revision. General questions, tools and app reads cannot fetch the raw
record. Each new read of a held badge rechecks its issuer and current standing.

Choose **Verify only** to review the offer first. You can decline it, save
without connecting or choose **Connect and save**. A pending offer can outlast
the five-minute connection receipt. If the private mailbox binding expires
before you finish, **Start again and send one code** begins a fresh request.
Home shows the pinned issuer’s `did:web` identifier while the credential is valid.

## Try it with an isolated test inbox

Use adjacent trusted checkouts of Home, Federation, Studio and Core. Install
the frozen dependencies and build Core’s credential, trust and attestation
packages as for the Studio journey. With Node 24, run from the Home root.

```sh
export AP_ISSUER_CORE="$(realpath ../agenticprimitives)"
export AP_ISSUER_STUDIO="$(realpath ../ap-studio)"
export AP_ISSUER_FEDERATION="$(realpath ../ap-federation)"
node --import tsx apps/agent-runtime/test/federated-email-browser.mts
node --import tsx apps/agent-runtime/test/federated-email-demo.mts
```

The first command after setup runs Playwright with Chromium. The second prints
a loopback URL. Leave the preselected test mailbox in place and choose
**Send one code**. In the test
mailbox choose **View code**. Enter the code in Home and follow the steps above.
Only `one@example.invalid` is accepted. The server runs one disposable test
person with simulated session, external custody, vaults, chain and inbox. The
Worker code issues and verifies a signed VC. Reloading checks the stored
credential again. Stop the process to discard that person's state.

## Operator bindings

The runtime requires a custody-grade Home session, the session credential’s
current custody on chain, an allowed HTTPS origin and CSRF verification. Its
`POST /session/federated-credentials` action is served through the normal
`/a2a` proxy. Bind private Workers directly. Give them no public routes.
Keep signing authority with the entitled external custodian.

Set `FEDERATED_CREDENTIALS_PROFILE` in the runtime to JSON containing
`audience` (the Connect address) and `profiles.EmailVerified` (the operator’s signed catalog pins, as described by
`HomeIssuerProfile` in `apps/agent-runtime/src/federated-offers.ts`). The
profile fixes each issuer, facet, definition, policy, framework, status lists
and root. Add `profiles.NameRegistered` for naming. Enabling protected naming
requires both issuer profiles. An absent profile shows that the service is
unavailable. Incomplete bindings refuse the action.

| Private binding | Responsibility |
| --- | --- |
| `FEDERATED_HOLDER` | Authenticate the session and current mandate, store mailbox versions in private storage, create operation-specific proofs via external custody and check the verifier’s grant before presentations. |
| `FEDERATED_ISSUERS` | Federation `createIssuerBinding` for challenge, confirmation, recovery and issuer offers. |
| `FEDERATED_RECEIPTS` | Separately deployed estate `createConnectReceiptBinding`, pinned to the email service’s receipt key. |
| `FEDERATED_TRUST` | Read the anchored facet, current signed status publication, protected role chain and the exact operation’s finalized name registration. |
| `FEDERATED_SPONSOR` | Store an immutable quote, authorize against current policy and balance, atomically debit once, then reconcile the registrar and refund ledger. |

Both Home and runtime must set `FEDERATED_PROTECTED_NAMING=true` together to
reserve naming sponsorship for this flow. Home then refuses legacy name
payments, including payment attempts using its own email index. Leave that
setting absent for the independent development-member path. The private
binding methods and JSON shapes live in
`apps/agent-runtime/src/federated-home-bindings.ts`.

## Accredited Open Badges

An estate can independently require a signed Open Badges 3.0 credential for
an estate credit rule. Set the rule’s `badge` to `accredited` and its
`accredited` object to the approved `badgeType`, `definitionDigest`,
`policyDigest` and `rootDigest`. Give each protected service one exclusive
rule. For naming, choose this gate or the protected mailbox path above.
Existing local rules remain separate.

Bind the Cloudflare Home’s `ESTATE_BADGE_GATE` to a private reader using
`createOpenBadgeGateBinding` in `apps/home/server/_lib/open-badge-gate.ts`.
The reader supplies Core’s `evaluateOpenBadgeGate`, pinned chain and status
readers, and an authorized presentation lookup that derives the pairwise
recipient from the exact authenticated holder presentation. It must check
subject, audience, request digest, expiry and the approved verifier before
opening the credential. The reader’s `consume` operation must atomically
enforce single use, standing and the current budget.

The Home first prepares an unsigned 30-second EIP-712 payment challenge.
After consent the private holder returns one opaque reference. Home
reconstructs the transaction from the current chain and signed ticket. The
reader checks the signed credential, both status lists, achievement, profile
and scoped accreditation. Only a matching decision covering the transaction’s
full validity window can release a signature. No raw badge is returned.
A stale or lost approval requires a new presentation.

## Publish an estate’s credential types

Each approved definition and each associated policy has a public address
`https://<home>/types/0x<64 lowercase hex digits>.json`. The digest commits
to the canonical JSON returned by Home. Anyone can read these resources
without signing in. Publication grants no issuing authority. The reader still
checks the definition digest in the issuer’s accreditation, its policy digest
and current standing.

1. Select the estate’s public `{definition, policy}` pairs. Keep holder records,
   credentials, evidence, proofs and secrets out of these documents. Use
   `prepareHomeCredentialRelease({estate, origin, kid, nbf, exp, profiles}, credentialProfileDigests)`
   from `apps/home/server/credential-types.ts` on the operator side. Supply
   Core’s `credentialProfileDigests` from `@agenticprimitives/verifiable-credentials`.
   Use the exact Home HTTPS origin, the delegated catalog key ID, and Unix
   seconds for the start and exclusive end. Check the resulting `pins` and
   `releaseDigest` against the approved stage manifest.
2. Have the entitled external custodian sign the returned canonical `payload`
   with the returned `protectedHeader` as a compact ES256 JWS of type
   `application/ap-credential-types+json`. The independent deployment pin is
   `{estate, origin, kid, publicKeyJwk, releaseDigest}`. Its public EC P-256 key
   comes from the approved catalog authority.
3. Call `await homeCredentialTypeSettings(pin, compactJws)` to verify the release
   and install **all** returned settings together on this estate’s Home.
   `ESTATE_CREDENTIAL_TYPES_PIN` is the JSON pin. `ESTATE_CREDENTIAL_TYPES_JWS`
   holds the signature envelope or the marker `parts:N` with numbered
   `ESTATE_CREDENTIAL_TYPES_JWS_1` through `ESTATE_CREDENTIAL_TYPES_JWS_N`.
   Check Worker binding capacity before installation. Cloudflare’s reserved
   `AP_HOME_ESTATE` and `AP_HOME_DOMAIN` must match the pin.
4. Read each resource by its approved digest on that origin and compare
   `credentialDigestOf` of the JSON to the path. Retain earlier pairs when
   adding a new version so readers can resolve earlier commitments. Renew
   the signed catalog before its expiry.

An unconfigured route or unknown digest returns 404. An incomplete, expired
or invalid release returns 503. No request supplies a key, holder, upstream
URL or selector. The route checks the complete catalog before serving one
resource and never returns its envelope.

## Local checks

Run `pnpm test` and `pnpm typecheck` in this repository. Studio can additionally
load `runHomeJourney` and `runHomeBadgeGate` from
`apps/agent-runtime/test/federated-journey.mts` with trusted checkout paths.
These exercises use ephemeral identities, private in-memory stores and
synthetic custody and settlement. The issuance, signature, status, trust,
ownership and Home state transitions run through the product code. No live
message, name reservation or payment is sent.

## Private services for a new estate

Install [the holder](federated-holder.md), [the trust reader](federated-trust.md)
and, for protected naming, [the sponsor](federated-sponsor.md) with the estate’s
own grants. The one-click builder drops these settings and service bindings
when it copies a sibling’s Worker configuration. Each approved release must
supply its own bindings, even under the same Cloudflare account. For operators
in different accounts, bind local services that authenticate the remote issuer.
The browser cannot supply service URLs.

The holder alone gets the scoped mailbox record. Keep that record out of the
ordinary interactions grant. Issuance and status keys remain with the external
custodian. Check the resulting profile and live grants before enabling protected
naming in Home and the runtime.
