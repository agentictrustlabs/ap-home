# OIDC account recovery evidence

D-P0-1 remains open. Spec 441 D4 keeps the existing OIDC custody root in place.
Do not move, replace or regenerate it during release, relayer rotation, a provider
change or this exercise. A missing map entry is especially dangerous because the
runtime records an unseen identity on first resolution. An empty restored map
could accept a new account for a returning resident.

## Offline acceptance checks

Compare three independently sourced inventories for one estate, chain, factory
and agreed enrollment cutoff. Preserve the original records. Use private files
outside any checkout in an owner-only directory. Restrict directory permissions
to 0700 and file permissions to 0600 or more restrictive. Never put credentials,
issuer values, raw subjects, tokens or provider responses in these inventories.
Treat even the hashed subject keys and account addresses as confidential.

1. Use a previously retained **baseline** from the original subject map. Reconcile
   its population against independent enrollment records, including residents
   who have not signed in since mapping began. Retain the exact file SHA-256,
   count, estate, chain, factory, cutoff and collection time separately in an
   approved, tamper-resistant record. A first snapshot taken after loss cannot
   establish continuity. Stop on any unexplained omission.
2. Obtain **restored** records from an isolated recovery copy before enabling any
   login or first-seen writes. Keep other factories and historical chain generations
   separate. Verify the target against the independently approved deployment record.
3. Obtain **rederived** results independently in the authorized recovery environment
   for every subject in the same cohort. Use the unchanged derivation scheme,
   subject rotation value, root and factory configuration. Do not populate this
   file from the restored map. A recovery operator must attest to the origin of
   these observations. The offline checker cannot establish that origin.

Each UTF-8 JSON object has exactly seven fields. The example uses fictional data.
Use the same shape for all three files, with the corresponding kind and actual
capture time in UTC. The first column of every pair is the exact runtime KV key.
The final component is the lowercase SHA-256 of issuer, a NUL byte and subject in
UTF-8. The second column is the Smart Agent address. Record every page exactly once.

```json
{
  "version": 1,
  "kind": "baseline",
  "estate": "sample",
  "chainId": 10001,
  "factory": "0x1111111111111111111111111111111111111111",
  "capturedAt": "2026-01-01T00:00:00.000Z",
  "bindings": [
    ["oidc-sa:10001:0x1111111111111111111111111111111111111111:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0x2222222222222222222222222222222222222222"]
  ]
}
```

Run locally with the independently approved pins and three private paths.

```sh
node scripts/verify-oidc-recovery.mjs "$ESTATE" "$CHAIN_ID" "$FACTORY" "$SUBJECT_COUNT" "$BASELINE_SHA256" \
  "$BASELINE" "$RESTORED" "$REDERIVED"
```

The checker reads local files only and reports counts, capture times and inventory
checksums. It requires exact agreement for the full nonempty population, accepts
row reordering and account address case changes, and refuses invalid scope,
future dates, incomplete captures and any missing, duplicated or changed mapping.
It does not write bindings, invoke providers, authenticate the evidence or
establish an acceptable recovery point. Compare the dates with the approved
recovery window and reconcile subsequent enrollments separately.

## Operator decision

Hold sign-ins and writes on any discrepancy. Preserve the original map, backups,
provider versions and audit evidence. Do not clear bindings, retry enrollment or
change the rotation counter to reconcile a disagreement. Escalate an unavailable
root or a required migration for an independently approved custodian recovery
that preserves each original account. Rehearse on an isolated copy first.

A separate operator must verify an authorized sign-in, account control, custody
policy, name, vault authorization and decryption of an existing record in the
isolated exercise. Include an offline check of the [vault recovery inventory](vault-key-durability.md).
Verify encrypted backup accessibility, independent recovery control and the
ability to return to the approved recovery point. Record times, counts, hashes,
exceptions, responsible reviewers and the decision privately. Approve any
production action separately. This evidence does not authorize one.

The legacy online single-subject diagnostic in `scripts/verify-custody-derivation.mts`
cannot establish full population continuity. A match compares one subject under
one configuration. It cannot prove possession of an identical master or that a
stored binding is recoverable. Keep it out of offline release checks.

The online diagnostic requires a protected standard input pipe containing a JSON
object with `iss`, `sub` and an optional nonnegative integer `rotation`.
It rejects command arguments and interactive input. Keep identities out of shell history.
Use only an isolated, authorized operator environment and a dedicated test
subject. Both comparison providers and their protected credentials must already
be configured. It requires explicit `CHAIN_ID`, `AGENT_ACCOUNT_FACTORY`,
`RPC_URL`, `AKCS_BASE_URL` and `AKCS_TENANT_ID` values. Use approved HTTPS
endpoints without embedded credentials, queries, fragments or redirects.
An exit code of 0 reports one matching custodian and account prediction.
A difference returns 1. Incomplete evidence or configuration returns 2.
Neither single-provider output nor a provider error counts as a match.

## Local regression checks

These tests use synthetic fixtures and in-memory provider responses. No live
operator configuration is needed.

```sh
node --test scripts/verify-oidc-recovery.test.mjs
node --import tsx --test scripts/verify-custody-derivation.test.mts
```
