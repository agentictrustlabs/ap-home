# Home’s private credential trust reader

Home checks a credential when the holder receives it and whenever the holder asks for its standing. The relying estate operates its own reader. An email issuer can sign a statement about a mailbox. The estate independently checks the issuer’s key, publication, accreditation and permission to make that statement for this audience. A name claim also needs evidence that the holder still owns that registration.

## Bind the reader

Use `createFederatedTrust(options)` from [federated-trust.ts](../apps/agent-runtime/src/federated-trust.ts) as the private Worker handler. Bind it to the [Home runtime](federated-home-credentials.md) as `FEDERATED_TRUST`. Disable public routes, previews and workers.dev for that Worker. Restrict the binding to the intended Home runtime. The internal URL identifies the service. Cloudflare’s private binding provides access control.

Load `audience`, `holderChainId` and both issuer profiles from the estate’s authenticated release. The profiles must match `FEDERATED_CREDENTIALS_PROFILE`. Pin each issuer’s CAIP-10 account, did:web identifier, credential type, ES256 public facet, definition and policy digests, trust root, framework and two Bitstring Status List URLs. In `publication.pins`, supply a separate ES256 publication key ID and public JWK, the Token Status List URL and its SD-JWT issuer facet. Each role has a distinct signing key. The reader needs only public verification material.

Install operator-controlled implementations of the following ports. Pin the matching Core release, registry addresses, chains, finality rules and approved data sources in the Worker configuration. Keep signing, private keys, RPC selection and issuer vault access outside this reader.

| Private request | Evidence the operator supplies |
|---|---|
| `/facet` | `readers.resolveFacet` checks the live Smart Agent facet against finalized chain state and signing entitlement. The service matches the complete DID, account address, key ID, suite, public coordinates and credential type before returning a public facet. |
| `/status` | `publication.current(type, expected)` independently authenticates the latest finalized head and both pinned publication authorities. Return null for pending, conflicting or unavailable evidence. `publication.read(type, sequence)` retrieves the exact signed revision and all three lists from approved storage. Bind `publication.verifyStatusRevision` to Core’s `verifyStatusRevision`. |
| `/grant` | `readers.resolveProtectedRole(type, query)` calls Core’s `resolveProtectedRole(query, bundle, readers)` using the approved grant chain, finalized registry state, signing rights and current grant status. A new check uses the service clock if the second changed during Home verification. |
| `/owner` | `readers.verifyOwner` looks up the settled purchase by operation ID. Match the stored holder, name and epoch. Use Core’s `verifyNameRegistration` with the original registrar event, pinned Commons client, current finality limit and verified account binding across chains. Require the returned owner and epoch to match the operation. A resolver target only identifies where the name points. |

The service accepts private JSON POSTs only. It refuses browser headers, extra request fields, unknown profiles and alternate URLs. Only the approved claim type and sequence reach the publication store. Credentials and email addresses stay in the holder’s vault.

## Publication and freshness

For each issuer the head contains `issuer`, `sequence`, `revisionDigest`, `checkedAt` and `freshUntil`. Use integer Unix seconds with a maximum five-minute observation lifetime. Compute `revisionDigest` as `sha256:` followed by the lowercase hexadecimal digest of the exact compact revision JWT. The authenticated head must come from the current finalized source, independently of the storage serving the JWTs.

A read checks the revision at the issuer’s `/status/revision`, verifies the two signed Bitstring lists and the signed Token Status List, then reads the authenticated head again. A changed sequence or digest discards the result. Home evaluates the credential’s own list slots. Suspension and revocation have explicit results. Missing or stale evidence returns unknown and prevents reliance on the credential.

Run `pnpm --filter @ap-home/agent-runtime exec vitest run test/federated-trust.test.ts test/federated-offers.test.ts` from the repository root. Studio’s [Home journey](../apps/agent-runtime/test/federated-journey.mts) exercises both issuers with synthetic keys, signed revisions and matching Core registry readers.
