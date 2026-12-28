# Private enrollment storage and display-name consent

The protected Home service uses two separate decisions for [one private read](470-private-profile-grant.md). The owner chooses the exact display name for this grant. The person signs a delegation with a recipient, method, target and time window. A second signature covers that same grant, owner, recipient, field, one use, expiry and a digest of the approved text. This is a self-asserted display name. A private grant conveys no registered-name credential, church membership or public profile.

## Storage boundary

Bind only the trusted private gate to the Vault Worker’s named `HomePrivateAgentVault` entrypoint. For enrollment and grants the only operations are `put(owner,id,data)` and `read(owner,id)`. The gate establishes control of the enrolled account before creating a plan, matches an existing pinned plan on return and checks the owner’s signatures before creating a grant. The service binding is privileged. The browser, public HTTP server and other consumers must never receive it. No HTTP route, general vault access, public index, key operation, list, update or deletion is added for these records. A separate operation handles [personal documents](470-private-home-records.md) under their own resource prefix.

The Vault Worker accepts only an exact initial controller record or a signed display-name grant. The canonical owner includes the estate chain. The resource is `private-agent:<digest>` under that owner. A plan digest identifies the complete plan record. A grant ID identifies the signed delegation. Keep both in the existing encrypted `vault_objects` store with classification `secret.high`. Each object gets a fresh data key. Bind owner, resource and classification into its envelope and use the per-person AKCS envelope key. No other vault resources or existing key bindings become accessible by enrolling. The gate ledger contains only durable commitments, session and withdrawal state. These security records have no public discovery or ontology question interface.

Require an acknowledged privacy-filtered D1 audit of each key operation. An error at the key service or the audit writer prevents release. Create only when the vault’s atomic revision condition reports that no row has ever existed. A repeated request succeeds only if the exact authenticated contents still match. Never resurrect a tombstone, replace a damaged record, use a fixture key or synthesize a default profile.

## Separate resource decision

After the gate accepts the recipient’s session, the resource independently reads the current grant and both active enrollment pins. Read only the matching owner's encrypted plan and grant. Recompute the delegation and the field permission from the configured policy and exact vouched text. Require both proofs and both agents' undeployed status. Reject another recipient, owner, grant, field, text or expiry, stale or frozen state, or a withdrawal during validation. Recheck the grant at the end. Only the single display name may return to the gate. The gate makes the final session and proof checks and atomically consumes one use before releasing that value to the recipient.

## AP1 configuration and checks

In the private gate's Worker configuration use

```toml
[[services]]
binding = "PRIVATE_AGENT_VAULT"
service = "ap1-estate-vault"
entrypoint = "HomePrivateAgentVault"
```

The existing AP1 Vault Worker holds `DB`, `CHAIN_ID`, `A2A_KMS_BACKEND=agentic-kms`, `AKCS_BASE_URL`, `AKCS_TENANT_ID=ap1-estate`, a protected `AKCS_TOKEN` and approved CVM protection levels. Its existing caller needs envelope key provisioning, data-key generation and unwrap for per-owner vault keys. Require `DEMO_VAULT_PROVISION_ENABLED=true` and `DEMO_VAULT_PROVISION_SKIP_PROOF=false`. Use the vault’s existing `vault-kek:<account>` purpose for that individual. Only the gate’s verified initial enrollment can provision the key. The token stays in that worker. A missing permission or unacknowledged audit blocks access. The private gate receives no key-service token or direct D1 Vault binding. Check the existing vault schema including revision migration 0011. Deploy the named Vault entrypoint before enabling the gate. Test enrollment, reopening, a scoped grant, exact text, withdrawal and single use in the deployment environment. A local test does not establish live key-service permissions.

## Local acceptance

Run `pnpm --dir apps/vault exec vitest run test/private-agent-storage.test.ts` and `pnpm --dir apps/agent-runtime exec vitest run test/private-agent-storage.test.ts`. The joint test uses AP1’s public signing policy, disposable signing keys, a simulated account reader, in-process key service replies and a migrated SQLite database. It exercises the real cryptographic envelope, account proof packaging, required audit writes and private gate. Separate checks cover replacement, tombstones, tampering, wrong text, withdrawal during verification, stale state, failed audit writes and simultaneous readers.
