# One contact profile across deployment

Home uses the existing `vault:impact-profile` record for a person's community contact details. The record is a version 1 Impact profile, under the lowercase account address, with the ordinary per-person envelope key and `internal` classification. The distinct seed resource `profile` is outside this operation. The original private profile, other private documents, enrollment and proof records remain encrypted under the chain-qualified owner. Existing display name grants keep their signed value and limits.

## Owner access before deployment

Only the trusted gate can call the named Vault service `HomePrivateAgentVault.profile`. Supply the owner, current enrollment commitment, expiry, exact command and proof of the owner's limited grant. Verify the signed proof in the Vault against the encrypted enrollment, the estate, chain, delegate, key, scope, session and time window. The gate enforces active session and withdrawal independently. Use a separate verification-only service binding to the estate runtime. Require an undeployed account before processing and again before release. Missing evidence, chain uncertainty, a failed audit, expired access, any existing ordinary binding for that owner or a revoked binding prevent private access. Do not install a standing vault key binding or expose an arbitrary signature, record or key operation.

AP1 adds a single service binding in the Vault Worker. The runtime entrypoint must exist before the binding is enabled.

```toml
[[env.ap1-estate.services]]
binding = "PRIVATE_AGENT_ACCOUNT"
service = "ap1-estate-runtime"
entrypoint = "HomePrivateAgentProof"
```

## Read and edit

Accept only `record.get` and `record.put` for `impact-profile`. On read, return the known contact fields and the revision. Use zero and a null record only for confirmed absence. Live revisions are the stored version plus one. Never reveal attestations, other fields or enrollment data. An edit replaces the displayed contact fields. Missing fields clear prior displayed values. Preserve existing attestations and unknown data, including any nested extensions. Reject writes to hidden fields, unsupported versions, ambiguous location precision and stale revisions. Refuse tombstoned or invalid rows.

Write with a single guarded statement that checks the prior revision, the original enrollment at its chain-qualified address and protection against a concurrently installed standard binding. Reopen or check the sealed result before acknowledgement. Withhold a response on ambiguous completion. Refresh before trying again.

## Transition and acceptance

An ordinary Home session after deployment uses the existing signed grants, interactions service and VaultKeyBinding checks. Never reuse the earlier proof, silently enlarge a grant, or promote a private document. Canonical fields may be available under approved profile sharing. The owner chooses the contact information to enter here.

Test the actual envelope and database schema. Read an earlier canonical document through the new interface and open a resulting edit through the ordinary Vault with the owner's verified key. Preserve unknown data and private documents. Exercise failed or missing proofs, ownership mismatch, expiry, deployment, revocation, unavailable services, stale and racing writes, damaged rows and tombstones. The tests use disposable keys and local fixtures.
