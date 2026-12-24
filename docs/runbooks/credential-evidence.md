# Credential evidence authority

Home requests permission for a specific membership, paid reader pass, MyOrgWallet statement or reader presentation. A separate operator process checks current delegations, prepares the issuance bytes and authorizes a single key action. The managed evidence key and the AKCS credential and device keys have different jobs. Keep their callers separate from the status-list publisher.

## Isolate the operator

Run one authority per tenant and chain on an isolated Azure VM with Node 24 and this repository's locked dependencies. Use a dedicated managed identity with sign access limited to one versioned, HSM-backed P-256 evidence key in Azure Key Vault. Restrict metadata access to the authority. Pin its public JWK, issuer and audience in the AKCS evidence verifier. Set the JWKS entry's `kid` to the result of `p256JwkThumbprint({ x, y })` from the key-custody package. Use separate AKCS callers with exact key and purpose restrictions. Keep the authenticated path between the issuer and AKCS private.

The authority signs `iss`, `aud`, `sub`, `iat`, `nbf`, `exp` and a fresh `jti`. Issuance adds `digest` (SHA-256 of the exact JWS signing input), `issuer_key_id` and `credential_type`. The lifetime is at most 60 seconds, capped by the caller lease, the signed delegation and any order expiry. The authority consumes the grant before release. The AKCS evidence verifier checks the digest and accepts the facet and type for audit. Its current check does not consume `jti`. Treat a returned issuance token as usable for the same digest up to expiry. Scope each issuer caller to the approved key and keep the token out of storage, logs and retries. Presentation evidence stays inside the authority's AKCS connection.

Give the authority a read-only policy directory with permissions scoped to its service account. Put its SQLite file on a separate persistent private volume with one writer. Publish the loopback listener through an HTTPS reverse proxy restricted to the estate callers, with a 96 KiB request cap, rate limits and no request, authorization or response body logging. Keep internal requests and proofs out of tracing.

The operator supplies `deployment.json`. Replace the examples with the exact network, identity, version and public key values.

```json
{
  "rpc": "https://town-rpc.example",
  "validator": "<universal signature validator address>",
  "akcs": "https://keys.example",
  "keyUrl": "https://<vault>.vault.azure.net/keys/<evidence-key>/<32-lowercase-hex-version>",
  "clientId": "<managed identity client UUID>",
  "publicKeyJwk": { "kty": "EC", "crv": "P-256", "x": "<public x>", "y": "<public y>" },
  "grants": { "source": "issuer", "origin": "https://issuer-approval.example" }
}
```

Use the town deployment record to populate `authority.json`. The [policy schema and request checks](../../apps/agent-runtime/src/evidence/authority.ts) define each field. Addresses are 20-byte hex. Times are Unix seconds. Generate independent, random base64url bearer values of 43–256 characters, one per role. Store each SHA-256 over the UTF-8 token as lowercase `0x`-prefixed hex in this policy. Set short validity windows and rotate the policy atomically. An issuer actor is the delegate authorized for those orders. The presentation actor must match the runtime delegate on the holder's signed standing permission.

```json
{
  "tenantId": "<estate AKCS tenant>",
  "chainId": 34348,
  "issuer": "https://evidence.example",
  "audience": "<AKCS evidence audience>",
  "enforcers": {
    "delegationManager": "<address>",
    "digestBinding": "<address>",
    "allowedMethods": "<address>",
    "allowedTargets": "<address>",
    "timestamp": "<address>",
    "value": "<address>"
  },
  "facets": [
    {
      "kind": "membership",
      "actor": "<issuer delegate>",
      "subject": "<issuing Smart Agent>",
      "keyId": "issuer-key:<facet>",
      "akcsKeyId": "<issuing key ID>",
      "credentialType": "<credential type on this facet>"
    }
  ],
  "callers": [
    { "role": "issuer", "actor": "<issuer delegate>", "tokenHash": "<hash>", "validFrom": 1, "expiresAt": 2 },
    { "role": "holder", "actor": "<holder delegate>", "tokenHash": "<different hash>", "validFrom": 1, "expiresAt": 2 }
  ]
}
```

Add one exact facet per supported order. Use `reader` for a paid reader pass. The `wallet` profile uses `MyOrgWalletStatement` on chain 34348 and omits `akcsKeyId`. The existing wallet binding selects its authorized key. Omit unused callers. A caller lease change takes effect during the next authorization check. Restart the authority to change other pins.

## Connect the issuer's decisions

For fresh purchases and approvals, configure an issuer-operated approval endpoint and place its separate bearer in `grant.token` with the authority. The [grant client](../../apps/agent-runtime/src/evidence/grants.ts) sends `POST /v1/credential-issue-grants` with JSON `{ id, intent }`. The issuer receives the complete normalized order, including claims and holder public key. Restrict this endpoint to the issuer responsible for these records.

1. Authenticate the authority. Look up the authoritative membership, paid settlement or signed statement approval in the issuer's records. Independently check the subject, order, exact claims, recipient key, validity and entitlement to the facet. Refuse any discrepancy or missing record. A proposal carries no permission.
2. Reconstruct the order from those records. Call `unsignedIssueGrant(policy, actor, order, nowSeconds)` and compare its `id` to the proposal. The helper constructs a five-minute AP `credential.issue` delegation with a digest-binding caveat over the whole intent. Have the issuing Smart Agent's authorized custodian sign its EIP-712 `digest`. Keep this custodian outside the workload and the evidence authority.
3. Return JSON `{ id, wire }` with the signature set on the returned wire and the salt encoded in decimal. Persist the identical signed wire under that order ID. Recheck the record on every lookup and refuse after withdrawal. The authority verifies the wire and live delegation status before assembly, before signing and before returning evidence. A new salt on each read changes the authorization and fails the request.

For preapproved orders choose `"grants": { "source": "directory" }` and provision the signed wire itself as `grants/<id>.json`. Remove it on withdrawal. The two modes are exclusive. The issuer's approval process and custodian decide which proposals to sign.

For presentations register devices from the independent holder enrollment record. Compute `deviceBinding(policy, actor, holder, keyId)` with lower-case addresses. Install `devices/<binding>.json` containing `{ "binding": "<binding>", "validFrom": 1, "expiresAt": 2 }` with the approved window. Delete the entry on withdrawal. Give the authority a separate `holder.token` limited to the enrolled AKCS device keys and `ES256_SHA256` with mandatory presentation evidence. Keep the runtime's provisioning caller limited to device lifecycle operations. The prover gets only the holder-role evidence caller. The authority verifies the standing and child delegations, challenge, audience, issuer facet and predicate before requesting the device signature.

## Start the service and bind Home

Initialize the ledger once on a fresh deployment. Run from the repository root on the operator machine.

```sh
export EVIDENCE_POLICY_DIR=/etc/ap-credential-evidence
export EVIDENCE_LEDGER=/var/lib/ap-credential-evidence/releases.sqlite
./node_modules/.bin/tsx apps/agent-runtime/src/evidence/server.ts --initialize
./node_modules/.bin/tsx apps/agent-runtime/src/evidence/server.ts
```

Use the last command for the supervised service. The private listener is `127.0.0.1:8791`. Route only `POST /v1/credential-evidence` with `Authorization: Bearer <role token>` and `Content-Type: application/json`. The body is `{ tenantId, chainId, request }`. The [issuance order types](../../apps/agent-runtime/src/evidence/client.ts) return `{ input, disclosures, evidenceToken }`. The [presentation client](../../apps/holder-prover/release-client.mjs) supplies the two wires and statement and receives only `{ signature }`. A refused request returns 403. No route accepts an arbitrary digest.

Set the runtime's `CREDENTIAL_EVIDENCE` secret to JSON `{ "url": "https://evidence.example", "issuer": "<issuer token>", "holder": "<holder token>" }` using a secure secret source and an HTTPS origin with no trailing slash. Keep tokens out of the estate declaration, command arguments and Wrangler plaintext variables. Match `CHAIN_ID` and `AKCS_TENANT_ID` to the policy. Provision a separate `AKCS_CREDENTIAL_ISSUE_TOKEN` with public-key read and `ES256_ISSUE_SHA256` signing only on the approved issuer keys. The runtime refuses credential issuance with a missing token or one shared with the runtime, status or holder callers. Keep the one-click `AKCS_ISSUER_TOKEN` limited to `ES256_STATUS_SHA256`. The MyOrgWallet service binding still verifies the approval, organization and workspace key facet and returns the exact authorized SD-JWT input. Its workspace supplies its own scoped AKCS signing caller.

```sh
cd apps/agent-runtime
pnpm exec wrangler secret put AKCS_CREDENTIAL_ISSUE_TOKEN --env "$ESTATE_ID" < "$SECURE_ISSUER_FILE"
pnpm exec wrangler secret put CREDENTIAL_EVIDENCE --env "$ESTATE_ID" < "$SECURE_CALLER_FILE"
```

On migration schedule a credential pause. Withdraw trust in the previous evidence key and remove the old issuance and presentation ES256 key secrets from every Worker and container revision before enabling callers. Rebuild the prover image, retire previous instances, and run `pnpm check:estate-shape` including the deployed secret-name check. Exercise a signed test order and a presentation on the target chain, then repeat with a withdrawn grant and a reused order. Confirm the authority refuses to release the consumed grant again. The authority also consumes the release in the durable ledger before the signing effect. If a response is lost, reconcile the operation with the issuer and vault before a new approval. Preserve the ledger across upgrades and fail closed on loss or rollback.


## Estate Connect membership issuance

Use the [operator release and renewal procedure](estate-issue-caller.md) to provision the dedicated caller for a one-click estate. The single-key procedure replaces the manual issuer token step above for EstateMembership. Grant each organization or reader issuer its own scope.

## Reader enrollment and settlement recovery

Bind the holder-role evidence caller, the `PROVER` container, `PROVER_SECRET` and a separate `AKCS_HOLDER_TOKEN` for key creation and public-key reads. Home checks these bindings and the issuance dependencies before a payment. The first buy request creates a public device record in the holder vault and keeps a pending thumbprint at `credential.device-key:reader:<issuer-address>`. An independent operator must validate the enrollment and install the approved device binding described above. Home never approves its own key. An unregistered device returns `reader_purchase_unavailable` without submitting payment. Use the thumbprint to locate the device record and enroll the same device. The holder can then retry.

Immediately before submitting payment the holder-role caller sends `{ kind: "reader-purchase", actor, holder, keyId }` inside the normal envelope. The authority verifies the active device binding and reserves one purchase for it in SQLite. This operation signs nothing. It returns `{ reserved: true }` exactly once. A second call, including after a restart or lost response, cannot submit another payment against that enrollment. An active delivered pass blocks renewal until expiry.

If a reservation was consumed, pause retries. Check the purse's transaction and treasury transfer on the configured chain. Match the settlement hash, device thumbprint, issuer's `credential.issued:settlement:<hash>` record, authority release and holder delivery record. If paid, reconcile delivery of the original issuance or arrange a refund before a fresh purchase. An issuer record marked `failed` alone cannot establish that the grant was unused. If no payment occurred, confirm that no transaction is in flight before retiring the device and enrolling a new one through the operator. Preserve the ledger and consumed grants through reconciliation. Never delete the reservation to retry a charge.

## Town accreditation during an estate build

Both hosting paths register the estate before the town observes accreditation. On the owner's accounts only the town's finish job can report this step. The operator binds Studio's estate accreditation service to independently confirmed registry changes and a delegated custodian. The service returns a public map called `pins`. Set that map as the JSON value of the GitHub environment variable `TOWN_ACCREDITATION_PINS` in the town's estate-oneclick environment. Each town entry contains its numeric chainId, deployment epoch, registry address, policy digest, HTTPS endpoint and public P-256 receipt key. Keep signing credentials in the operator service.

A fresh build declares the estate Smart Agent as a service. An older untyped agent needs its current custodian to declare its type before the town can proceed. Keep an existing organization or service type. Never use the identifier suffix to infer the type.

The builder submits a fresh read challenge bound to the exact request, estate account, chain, epoch, registry and scope. Missing pins or pending finality leave the step waiting. Rerun the same approved build after the operator has confirmed the grant. Expired, replayed or conflicting responses stop the step. Every resume rechecks current authority. The receipt identifies a baseline membership grant. Independent issuer and protected verifier acceptance each require separate evidence through `ap-studio credentials check`.
