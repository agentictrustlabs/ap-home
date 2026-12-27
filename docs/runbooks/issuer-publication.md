# Operate an issuer with external status custody

The credential vault owns issuance records, history, the operation journal and retained receipts. The issuer account commits one digest under a registered AgentProfileResolver predicate. The Home Worker serves the DID, three signed lists and one signed revision. It can lose its entire OPS cache and rebuild from the private publisher.

## Install the private services

1. Provision the [evidence authority](credential-evidence.md) outside the estates. Keep the issuer, presentation and status revision approvals separately scoped. An estate gets revocable caller credentials. The authority's managed identity gets signing access to its designated version of a Key Vault key. Keep private keys, grant decisions and signing input construction out of model prompts.
2. Provision separate AKCS callers for list signing and revision signing. The first gets only `ES256_STATUS_SHA256` on the two declared facet keys. The second gets only `ES256_STATUS_REVISION_SHA256` on one dedicated `issuer-publication:<id>` key. Pin the revision public JWK separately. Configure AKCS `[revision_evidence]` with ES256, independent issuer, audience and public JWKS. Use the managed key's RFC 7638 thumbprint for the approval key ID. Pin the AKCS tenant, caller identities, allowed protection levels, key versions and endpoint in the operator deployment.
3. On the issuer chain pin the resolver, issuer and registered bytes32 predicate. Provide an authenticated chain reader supporting `finalized`. On a different chain pin the verifier's ERC-1271 contract and reader. Obtain both operators' current accreditation grants and retain the signed policy separately. Verify operator independence at enrollment. A difference in account addresses alone cannot establish who controls them.
4. At the vault install a current external KEK binding for this server. Use the existing `issue_org_entitlement` act to give the publisher the exact resources below under the host's MCP audience and purpose `credential-status-publication`. Issue grants for concrete record keys, including new receipt digests as they are confirmed. The separate publication delegation permits only the stated families, the pinned vault server, a finite time window and zero value. Bind its approved hash separately. A restricted field projection or unfulfilled additional constraint stops publication.

| Vault resource | Operation |
| --- | --- |
| `vault:credential.status:` | Read the inventory prefix |
| `vault:credential.status:<credentialDigest>` and `vault:credential.issued:<credentialDigest>` | Read an exact pair |
| `vault:credential.publication:journal:<chainId>` | Read and write the journal |
| `vault:credential.publication:<receiptDigest>` | Read and create an immutable receipt |
| `vault:credential.publication:release:<publicationKeyId>` | Write permission for this publication release |

## Bind the installation

Use `createPublicationGrant` in the private runtime. Bind its environment, issuer, publisher, wire, approved digest and publication key ID at installation. Give the vault an authenticated connection to the grant checker. Use `installIssuerPublication` in the vault with the same issuer and publisher. Supply the two pinned chain clients, `restoreCredentialStatusSlots` from Core, the approved list IDs, a clock, an independent `approveAct` check against the authorized issuer mutation, and `observer.readObservation` for the signed witness. A request cannot supply any of these decisions.

Connect `source` and `authorizeRelease` privately to `createCustodiedPublication` on the managed identity host. Use matching builds of Core's `createAkcsEs256Signer`, `issueStatusRevision` and `verifyStatusRevision`. Configure `publisher.liveness` from the current on-chain facet reader. Pin the Home origin and both facet hashes. Expose only `current()`, `publish()` and `verifyRevision(token,input)` through a private RPC binding named `ISSUER_PUBLICATION`. The public Worker has no slot reader, mutation, grant management or arbitrary signing method.

Set the estate issuer's `statusMode` to `vault` for this binding. Withdraw the old bootstrap caller from the runtime before switching. A conflicting binding, missing dependency, unavailable head or expired grant stops status serving. The estate builder preserves vault mode on re-runs. Check release versions and grant provisioning before upgrading an existing issuer.

## Run and recover an authorized change

1. In the issuer's existing act, compute the digest of the authorized operation. Call `journal.begin(operation, expectedSequence)` before touching history. Enrollment uses sequence zero and its own permission.
2. Commit the authorized status transition in the vault and reconstruct the next inventory head with Core. Submit the unsigned `statusCommitmentCall(profile, head)` through the issuer account's existing execution ceremony. The issuer authorizes this exact call. The publishing delegate has no permission to change status or submit a transaction.
3. Wait for the matching finalized commitment. Use `journal.finalize(operation, head)`. A pending entry survives restarts. Resume the same operation against its original expected sequence, reconcile its actual effect and avoid repeating a transaction. Reconcile missing private history from the issuer backup. Never reset the sequence or publish empty lists to recover.
4. Have the verifier read the signed publication independently. It signs the digest of `IssuerPublicationObservationV1` with its issuer, observer ID, sequence, receipt digest, observation time and expiry. The vault checks ERC-1271 at the verifier chain's latest and finalized blocks. Store the observation with `receipts.retain(receipt)` and confirm its exact digest with `journal.confirm(receiptDigest)`.
5. For a protected action require a fresh `journal.readConfirmedHead(issuer, receiptDigest)` for the observed publication. A replacement signature may share the previous sequence. Renew the observation before its signed deadline or five minutes, whichever comes first. Recheck holder consent, current grants and the right to execute the action separately.

Use Studio's `credentials cross-town` rehearsal before an operator trial. For the trial retain deployment IDs, approved public pins, finalized block hashes, status decisions and receipt references. Keep raw credentials, issuer history, witness signatures and caller secrets with their owners.

## Install an estate publisher with the estate builder

> An estate on the estate station (Ring 0 spec 465) does not use this section. Its vault clock asks the station's publication process for the four signatures. See [Where each signature is made](connect-credential-acts.md#where-each-signature-is-made).

Run from the estate's Home checkout after its issuer step has registered the Connect agent and both key facets. The builder uses the selected estate's `ISSUER`, `BROKER_ISS`, `PROFILE_RESOLVER`, chain ID and service agent. The private Worker can request a signed publication. The issuer alone can advance the inventory.

### Prepare the public manifest

Use the exported `Installation` type in `scripts/lib/estate-publication.mts`. The manifest contains only public installation data and the head that the authorized vault act computed.

| Field | Source |
|---|---|
| `type`, `estate` | `ap.estate-publication.v1` and the estate ID |
| `vpcServiceId` | UUID of this publisher's private Cloudflare VPC service |
| `resolver`, `predicate` | Lowercase town profile resolver and registered bytes32 status predicate |
| `revision.keyId` | `issuer-publication:<estate>-connect-1` |
| `revision.akcsKeyId`, `revision.publicKeyJwk` | Dedicated revision key UUID and public P-256 point with only `kty`, `crv`, `x`, `y` |
| `head` | Exact Core `credentialStatusHead(issuer, sequence, histories)` output from the vault |

At enrollment the vault may prove that it has zero credentials with `credentialStatusHead(issuer, 1, [])`. This still requires the enrollment act, authenticated inventory enumeration and finalized commitment. Any missing history for a committed credential blocks publication. A later empty inventory is refused.

```sh
publication=(pnpm exec tsx scripts/estate-oneclick/issuer-publication.mts --estate "$ESTATE" --manifest "$MANIFEST")
"${publication[@]}"
"${publication[@]}" --install-private
```

The first preview gives the public installation pins, exact unsigned zero-value resolver call and approval digest. Have the existing authorized issuer act submit that call and finalize the matching journal operation. The second preview compiles the private Worker offline and prints the separate Worker approval digest. A change to either facet, VPC service or revision key changes the installation.

### Connect external custody

Use the first preview's approved plan with `scripts/lib/estate-publication-host.mts`.

1. At the vault give `installIssuerPublication` the output of `vaultPublicationPins(plan)` together with the chain, observer, grant and act checks above. Keep the journal and observer receipts in the vault.
2. At the operator give `estatePublicationHost(plan, authority, callerSha256)` the scoped source and release authorization ports, live facet reader, distinct AKCS lists and revision callers, managed evidence approval and revision-capable `createAkcsEs256Signer` from the operator release. The AP1 operator uses `@agenticprimitives/key-custody@1.0.0-alpha.53`. The caller hash is SHA-256 in lowercase hex over a dedicated VPC bearer. Bind the returned `server` to `127.0.0.1:8793` in this installation's isolated network namespace. Route its private VPC service to that loopback address. Use a separate namespace or host for each installation.
3. After authorization, obtain the signed public set with `await publicationSnapshot(plan, service)`, using the returned `service`. Save that result as the snapshot file. Preserve the authority ports, managed identity and service credentials outside the checkout.
4. Have the operator place only `PUBLICATION_CALLER` in an owner-only JSON file outside the repository. Its value is the same dedicated bearer, 43–128 base64url characters. Use the existing operator Cloudflare environment for the target account. No caller is read during preview.

### Install, stage and verify

```sh
"${publication[@]}" --install-private --approve "$WORKER_APPROVAL" --caller-file "$CALLER_FILE" --run
"${publication[@]}" --version "$PUBLISHER_VERSION" --snapshot "$SNAPSHOT" --approve "$PLAN_APPROVAL" --run
```

The first command creates only the named private Worker. It runs the deployment guard, refuses replacement, disables public and preview URLs and checks the deployed module hash, private bindings and active version. Retain the reported version. If an installation already exists, use its verified version in the second command. Withdraw the old runtime `AKCS_ISSUER_TOKEN` before that command. Set `ESTATE_PUBLICATION_RPC_URL` through approved operator access to the town's HTTPS reader with latest and finalized support.

The second command checks the DID, live facets, three list signatures, revision key and both chain views. It stages vault mode, public revision pins and the private service binding in this estate's declaration and runtime configuration. Release the reviewed runtime through the normal estate deployment. Then run the public check with the current vault head.

```sh
"${publication[@]}" --version "$PUBLISHER_VERSION" --check
```

This last check takes every signed list and revision from Home and compares the active private Worker, the runtime installation, the independently configured revision key and the finalized commitment. The observer's separate signed receipt remains necessary for a protected action.
