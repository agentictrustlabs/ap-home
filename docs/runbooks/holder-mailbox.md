# Email credentials in the personal vault

The Home dashboard uses `POST /a2a/session/federated-credentials`. The runtime handles `POST /session/federated-credentials`. Keep `FEDERATED_CREDENTIALS_PROFILE` absent until all private service targets, approval evidence and issuer pins are in place. Signing into Home and requesting a credential are separate actions.

## Private services

Give the runtime a direct service binding to the estate Home called `HOLDER_HOME_AUTH`. Home checks the exact bearer at `GET /me/holder-session` with the existing broker sign-out cutoff. A valid session returns an empty 204 and its expiry. The runtime requires the canonical `FEDERATED_HOME_ORIGIN`, estate, chain and custody-grade session. It cannot query the broker database.

Use `apps/agent-runtime/wrangler.federated-holder.toml` and `wrangler.ap1-holder-ports.toml` in the same directory. Replace every template service with the approved private target. Give the four role Workers and holder the same public `HOLDER_SITE` JSON containing `estate`, numeric `chainId`, `origin`, `audience` and `emailIssuer`. Each role has one `ESTATE` service binding to a named runtime entrypoint.

| Holder binding | Template environment | Runtime RPC |
| --- | --- | --- |
| `HOLDER_SESSION` | `session` | `HolderSession.verifySession(token)` |
| `HOLDER_CUSTODY` | `custody` | `HolderCustody.hasCustody(owner)` |
| `HOLDER_POLICY` | `policy` | `HolderPolicy.authorize(owner,intent,nonce?)` |
| `HOLDER_MAILBOX` | `mailbox` | `HolderMailboxVault.read(scope,key,owner)` and `compareAndSet(scope,key,revision,next,owner)` |

These four workers share one estate authority. Keep HTTP routes, workers.dev and previews off. Release the holder and mailbox RPC versions together. The short-lived owner reference is valid for up to 30 seconds in the person's object. Each new action requires a fresh Home session check. Custody and the associated mailbox grant are checked again on each read and write.

## Approval and storage

Build Home with the exact estate `NEXT_PUBLIC_INTERACTIONS_SERVICE_SA` and `NEXT_PUBLIC_VAULT_SERVER_ID`. Match these to `INTERACTIONS_SERVICE_SA` and `VAULT_SERVER_ID` on the runtime and the resource server on the vault. Refresh the ordinary interactions grant for `vault:credential.federated:home` to store journey state and accepted credentials.

“Allow mailbox access” requests a separate 75-minute, zero-value read/write delegation for `vault:credential.federated:mailbox` on that server. Home submits `{action:"grant-mailbox", wire}` to the same endpoint. This step sends no mail. The runtime rejects broad grants and grants with more than 90 minutes remaining. Its owner object stores the signed delegation and serializes revision-checked updates to the encrypted vault. Mailbox expiry ends the verification window. The encrypted record remains until replacement. Treat expiry and deletion as separate retention controls.

## Required release inputs

- Supply the audience and approved `EmailVerified` profile in `FEDERATED_CREDENTIALS_PROFILE`. Preserve any existing `NameRegistered` profile. Protected naming additionally needs that profile and `FEDERATED_SPONSOR`.
- Bind separate private `FEDERATED_HOLDER`, `FEDERATED_ISSUERS`, `FEDERATED_RECEIPTS` and `FEDERATED_TRUST` services. The issuer needs authorized mailbox resolution for the exact request and version, an approved sender and current signing authority.
- The email policy verifies exact consent and delegated authority for zero-value email operations. Supply purpose-scoped `HOLDER_SIGNER.sign` and `HOLDER_EVIDENCE.verify`. Mailbox access alone cannot approve issuance.
- Configure `wrangler.federated-trust.toml` with the same profile, `CHAIN_ID`, `FEDERATED_TRUST_PINS` and verified sources for `TRUST_FACETS`, `TRUST_GRANTS`, `TRUST_HEADS`, `TRUST_PUBLICATIONS` and `TRUST_REVISIONS`. Include `TRUST_OWNERS` when checking names.

## Approval, signing and delivery

An authenticated Home command selects the action, private references, pinned issuer and vault scope. The owner object admits each intent through a one-use private session reference with a lifetime of at most 30 seconds. Mailbox reads return a matching-address flag and record references. Policy approval commits to the exact operation, session, live delegation, mailbox revision and request nonce. Replacing the grant invalidates outstanding references. An evicted session requires a new action.

Bind the signer's `HOLDER_APPROVAL` to the runtime's `HolderSigning` entrypoint. Its `authorizeSigning(proof)` consumes the exact approved signing input once. Give the private issuer authority access to `HolderRelease.inspect(proof)` and `HolderRelease.deliver(proof)` only. Inspection returns the proof digest, deadline and rate-limit handles. The sender can retrieve a destination once for the matching send after signature authorization. All three checks re-read the current grant, custody and encrypted mailbox. A proof expires no later than the consent window.

Provision the runtime's `HOLDER_LIMIT_KEY` separately as 32 random bytes encoded with unpadded base64url. Keep it stable across releases. It derives distinct private HMAC handles for the normalized destination, canonical subject and source estate. Rotation changes the handles and requires coordination with the issuer's quota window.

The templates leave profiles and approvals unset. Keep mailbox data, bearers, wires and codes out of logs and release artifacts.

## AP1 routing

For `ap1-estate`, use `https://ap1.agenticprimitives.net`, chain `3432073`, and `wrangler.ap1-holder-ports.toml`. The four private services point to the named entrypoints on `ap1-estate-runtime`. Add the Home binding alongside the runtime's existing service bindings.

```toml
[[env.ap1-estate.services]]
binding = "HOLDER_HOME_AUTH"
service = "ap1-estate-home"
```

## Sign and independently verify an email action

The two private Workers in `wrangler.holder-proof.toml` accept only RPC calls.
Give each the release's public `HOLDER_SITE`. Pin `HOLDER_KEY` independently
with the federation issuer's CAIP-10 in `issuer`, the federation email service
origin in `venue`, and the holder delegate's `kid` and `publicKeyJwk`.
The federation must separately pin the same public verification key. It checks
the issuer, subject, Connect audience, grant, mailbox revision, exact operation
and nonce. Each operation uses a new short-lived proof.

Only the signer gets `HOLDER_AKCS` with `baseUrl`, `tenantId` and `keyId`.
Bind HOLDER_APPROVAL to the estate runtime's one-use HolderSigning RPC,
HOLDER_AUTHORITY to the external authority broker, and AKCS to the restricted
custody gateway. The evidence Worker needs no service bindings.

The broker independently validates current delegation and consent, derives
the signed bytes with `holderSigningInput` from the approved request and
pinned configuration, and releases a bound evidence token for the computed
SHA-256 digest and exact venue. Authorization expires with the request within
30 seconds. Workload credentials may last at most a minute and are obtained
per call. Neither tokens nor private keys belong in the Worker settings.
A missing broker, stale approval or mismatched public key must stop the flow.
