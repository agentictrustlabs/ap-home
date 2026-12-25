# Home’s private credential trust reader

Home checks the issuer when the holder accepts a credential and whenever the holder asks for its standing. The estate independently verifies the issuer’s key, publication, accreditation and permission to make the statement for this audience. A name credential also requires evidence that the holder still owns the registration.

## Bind an estate

Use [the private Worker entrypoint](../apps/agent-runtime/src/federated-trust-worker.ts) and its [split deployment template](../apps/agent-runtime/wrangler.federated-trust.toml). Bind the intended [Home runtime](federated-home-credentials.md) to this Worker as `FEDERATED_TRUST`. Keep public routes, previews and workers.dev disabled. Cloudflare service bindings provide the private transport. The internal URL identifies the handler.

The release operator supplies three public variables from the approved estate release. The template carries no issuer keys, instance settings or deployed reader addresses.

| Variable | Value |
|---|---|
| `CHAIN_ID` | The holder estate’s chain ID as a positive decimal string. Issuer accounts carry their own chain IDs. |
| `FEDERATED_CREDENTIALS_PROFILE` | Use the same serialized `{audience, profiles}` as Home. The audience is the estate Connect address. Each profile pins the issuer account, did:web ID, credential type, context, public ES256 facet, definition and policy digests, lifetime, root, framework and two Bitstring Status List URLs. |
| `FEDERATED_TRUST_PINS` | Serialize `publication.pins` from [FederatedTrustOptions](../apps/agent-runtime/src/federated-trust.ts). Use exactly the same profile names. Each entry has `keyId`, `publicKeyJwk`, `tokenList` and `tokenFacet`. The first two identify the public revision key. The last two specify the pinned HTTPS Token Status List URL and its ES256 SD-JWT facet. |

For email alone, configure only `EmailVerified` in both maps. Omit `TRUST_OWNERS`. For the paired installation, add `NameRegistered` to both maps and bind `TRUST_OWNERS`. The two issuers have distinct accounts, roots, keys and definition and policy pins under the same framework. Home configures sponsorship separately.

Keep the issuer vault’s internal list identifier out of the Home profile. The trust pins carry the public token URL. Pin distinct public P-256 keys for issuance, revision signing and the Token Status List. The trust Worker has no need for a signer or vault access.

## Private RPC bindings

Replace each template service name with the approved independent reader for that role. Each binding calls a typed RPC method on the bound Worker. The [TrustWorkerEnv interface](../apps/agent-runtime/src/federated-trust-worker.ts) derives its method types from the existing private reader. The entrypoint checks that each required method is present and that the binding objects are distinct. Verify the actual target identities and operator independence when preparing the release. Different binding names can point to the same deployment.

| Binding and method | Operator responsibility |
|---|---|
| `TRUST_FACETS.resolveFacet(keyId, context)` | Resolve the active issuer facet and signing entitlement from finalized chain state. The Worker compares the DID, address, key ID, suite, public coordinates and type. |
| `TRUST_GRANTS.resolveProtectedRole(type, query)` | Use Core’s protected role resolver with the approved grant chain, finalized registry state, signing rights and current status. The Worker restricts purpose, selectors, retention and audience and checks again if the clock crosses a second. |
| `TRUST_HEADS.current(type, expected)` | Authenticate the latest finalized head and active revision and token keys against the supplied public pins. Return null for pending, conflicting or unavailable evidence. |
| `TRUST_PUBLICATIONS.read(type, sequence)` | Retrieve the exact public revision, validity interval and three signed lists from approved storage. Only the approved type and sequence reach this reader. |
| `TRUST_REVISIONS.verifyStatusRevision(token, expected)` | Supply Core’s matching revision verifier through an independent service. The Worker requires a literal true result for the exact issuer, public key, sequence, validity interval, URLs and signed list bytes. This keeps the verifier outside the estate runtime’s published package pins. |
| `TRUST_OWNERS.verifyOwner(input)` | For a paired estate, match the settled purchase, holder, name and epoch. Use Core’s name verifier with the original registrar event, pinned Commons client, current finality and verified cross-chain account binding. A resolver target alone proves no ownership. |

## Publication and freshness

The private reader accepts JSON POSTs to `/facet`, `/grant`, `/status` and, in paired mode, `/owner`. Invalid installations return HTTP 503. Refused private operations return HTTP 403. Missing grants and unavailable or stale evidence prevent reliance. Keep email addresses, credentials and Home sessions out of the trust bindings.

A finalized head contains `issuer`, `sequence`, `revisionDigest`, `checkedAt` and `freshUntil`. Use integer Unix seconds with a maximum five-minute observation lifetime. The digest is `sha256:` followed by the lowercase hexadecimal digest of the exact compact revision JWT. The authority supplying the head is independent of the publication store.

The Worker checks the revision at the issuer’s `/status/revision`, verifies both signed Bitstring lists and the Token Status List, then reads the head again. A changed sequence or digest invalidates the result. Home checks the holder’s actual credential slots to determine suspension and revocation.

## Local checks

Run from the repository root. The dry run builds a private bundle without deploying it.

```sh
pnpm --filter @ap-home/agent-runtime exec tsc -p tsconfig.json --noEmit
pnpm --filter @ap-home/agent-runtime exec vitest run test/federated-trust-worker.test.ts test/federated-trust.test.ts test/federated-offers.test.ts
pnpm --filter @ap-home/agent-runtime exec wrangler deploy --config wrangler.federated-trust.toml --env split --dry-run
```

The [email demo](../apps/agent-runtime/test/federated-email-demo.mts) uses the private entrypoint with synthetic authorities. Studio’s [Home journey](../apps/agent-runtime/test/federated-journey.mts) exercises both issuer profiles with signed revisions and local registry readers.
