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
