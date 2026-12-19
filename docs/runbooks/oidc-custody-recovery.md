# OIDC account recovery evidence

D-P0-1 remains open. Spec 441 D4 keeps the existing OIDC custody root in place.
Do not move, replace or regenerate it during release, relayer rotation, a provider
change or this exercise. Production resolution and derived token
storage now require a valid, previously approved subject-to-account binding.
A missing or unreadable row stops resolution. A conflicting row stops it as
well. Neither action repairs the map. Development retains first-use enrollment.
All production users, including first-time users, need a binding before login.
Check this prerequisite before rollout. Earlier deployments may still write
on first sight, so hold logins during recovery.

## Evidence boundaries

Preserve the original records at an agreed enrollment cutoff. Use private files
outside any checkout in an owner-only directory. Restrict directory permissions
to 0700 and file permissions to 0600 or more restrictive. Never put credentials,
issuer values, raw subjects, tokens or provider responses in these inventories.
Treat even the hashed subject keys and account addresses as confidential.

A successful command establishes only agreement among the supplied files and
pins. The tools cannot authenticate who approved an enrollment, distinguish a
relabeled copy from independent derivation, prove custody or authorize writes.
Keep independently approved counts, digests and source provenance outside the
backup. Computing a digest from the same directory during a rehearsal checks
internal consistency only. An empty restore never suffices for recovery.

## Full namespace and historical retention

Start with a complete namespace snapshot, including all pages. Obtain the estate,
chain and current factory independently from the approved deployment record.
Reconcile counts for each exact key format at the same cutoff. Use only the
following layouts, where the digest is 64 lowercase hex characters.

| Group | Original KV key | Interpretation |
| --- | --- | --- |
| Current | `oidc-sa:<chain>:<lowercase factory>:<digest>` | Current factory population |
| Chain only | `oidc-sa:<chain>:<digest>` | Historical observation without a factory |
| Unscoped | `oidc-sa:<digest>` | Historical observation without a chain or factory |

Preserve every key as captured. Never add a missing prefix, infer a factory,
coalesce records by account, or backfill current bindings using history. Hold
unknown formats or additional factories for separate review. A historical-only
subject may already have an account. A subject appearing with different accounts
across eras requires continuity review even if every restore byte matches.

The private snapshot directory contains nine data files and `checksums.json`.
The checksum file maps each relative file name below to its lowercase SHA-256
hex digest. Supply the separately retained digest of `checksums.json` itself.

- `all-bindings.json` contains the complete array of original key/address pairs.
- `active/baseline.json` and `active/restored.json` are seven-field current factory
  inventories in the format below. Use the exact current factory keys only.
- `legacy-chain-current/baseline.json`, `legacy-chain-current/restored.json`,
  `legacy-unscoped/baseline.json` and `legacy-unscoped/restored.json` each
  contain a raw pair array for the named group. Retain empty arrays for absent
  historical groups when independently confirmed.
- `local-restore.sqlite` is a closed, checkpointed, isolated restore with a
  single table `subject_sa_map(binding_name TEXT PRIMARY KEY, account TEXT)`.
  Do not point this command at a live database. The checker opens it read-only.
- `summary.json` records `estate`, baseline `capturedAt`, binding count `total`,
  distinct `subjectDigests` and `accountCount`, distinct `historicalDigests`,
  `historicalWithoutActive` and `activeWithoutHistorical`. These last two count
  subject digests in only one of the two populations.

```sh
node scripts/verify-oidc-namespace.mjs "$ESTATE" "$CHAIN_ID" "$FACTORY" \
  "$SUBJECT_COUNT" "$CHAIN_ONLY_COUNT" "$UNSCOPED_COUNT" "$CHECKSUMS_SHA256" "$SNAPSHOT"
```

Here and below `SUBJECT_COUNT` counts current factory bindings only. The command
requires a nonempty active population, checks every file, compares the exact
current and historical groups to the full snapshot, and checks SQLite integrity
and every restored pair. It reports population and overlap counts only. A
successful result does not resolve historical differences or establish when
the backup was collected relative to an incident.

## Current factory inventory comparison

Compare three independently sourced inventories for the same estate, chain,
factory and cutoff. Use the two checked active inventories above as the first
two inputs. A third, independently collected input is still required. If it is
unavailable, stop after the retention check and record the missing evidence.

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
checksums. It requires exact agreement for the nonempty current factory
population, accepts row reordering and account address case changes, and refuses invalid scope,
future dates, incomplete captures and any missing, duplicated or changed mapping.
It does not write bindings, invoke providers, authenticate the evidence or
establish an acceptable recovery point. Compare the dates with the approved
recovery window and reconcile subsequent enrollments separately.

## First registration in production

The registration check is offline. It needs no credentials or raw identities.
Keep all files outside source control with the permissions above. Pause
enrollment, establish a consistent cutoff and use two independent reviewers.
If a returning resident lacks a row, follow recovery instead of registration.

1. Verify each new subject through the approved enrollment process. Check both
   current and historical enrollment records for any prior account. Obtain the
   expected account from the approved, unchanged derivation environment and
   record the scoped subject key and address. Independently retain the reviewed
   addition count and the exact SHA-256 of this approval file.
2. Use the seven-field inventory format above. The `baseline` is the independently
   retained prior map. The `current` inventory is a fresh complete observation.
   The `approved` inventory contains only the new pairs. The `rederived` inventory
   covers every original and new pair, collected independently after the first
   three records. Keep the chain, factory and estate identical.
3. For an existing estate, complete the retention check above first. Supply the
   exact full `all-bindings.json` from the same cutoff and its separately reviewed
   SHA-256 digest as `NAMESPACE_SHA256`. Verify the proposed addition without
   altering the live map. The active slice must match the baseline exactly.
   Any subject digest or account already seen in history stops enrollment.

```sh
node scripts/verify-oidc-enrollment.mjs "$ESTATE" "$CHAIN_ID" "$FACTORY" \
  "$SUBJECT_COUNT" "$BASELINE_SHA256" "$ADD_COUNT" "$APPROVED_SHA256" \
  "$BASELINE" "$CURRENT" "$APPROVED" "$REDERIVED" \
  "$CHAIN_ONLY_COUNT" "$UNSCOPED_COUNT" "$NAMESPACE_SHA256" "$SNAPSHOT/all-bindings.json"
```

For a demonstrably new estate only, place `--new-estate` before the estate name
and omit the four final history arguments. Supply a separately approved empty
baseline, count zero and an empty current inventory. Never use this mode for lost
records, a new factory or a replacement root in an existing estate. The checker cannot authenticate approvals or prove
that an estate has no prior residents.

4. Stop if any digest, count, scope, original population, predicted address or
   subject differs. Reject reused accounts. The result gives counts, checksums
   and limits of the check. Confirm the scope and the absence of each new key again
   under exclusive maintenance. After separate approval, the authorized
   operator inserts only the approved new key/value pairs into `SUBJECT_SA_MAP`
   with no expiration, preserving all old entries. The checker never writes them.
5. Wait for replication and reconcile every binding against the approved union.
   Retain the verified complete inventory as the next `baseline` with an
   independent count and pinned checksum. Repeat the offline recovery check
   with fresh observations before reopening access. Never reset or overwrite a
   binding to make the check pass.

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
node --test scripts/verify-oidc-recovery.test.mjs scripts/verify-oidc-enrollment.test.mjs
node --import tsx --test scripts/verify-custody-derivation.test.mts
```

## Check whether accounts have a second credential

Use the current factory's private baseline and the operator-approved HTTPS gateway in `RPC_URL`.
Protect gateway credentials and run this in a private shell without command tracing. Do not use
an older namespace as the current baseline. Get the baseline digest, expected count, custody policy
and factory from the separate enrollment and deployment records.

~~~bash
node scripts/check-oidc-recovery-coverage.mjs "$ESTATE" "$CHAIN_ID" "$FACTORY" "$CUSTODY_POLICY" \
  "$GENERATION" "$EXPECTED_COUNT" "$BASELINE_SHA256" "$BASELINE_FILE"
~~~

The report uses a single block number with a repeat block-hash check. Exit 2 means incomplete
evidence. Exit 1 means at least one row is undeployed, has only one credential, or uses a different
custody policy mode. Exit 0 indicates at least two credentials on each deployed mode-zero account.
Counts cannot prove that a second person or device can actually sign. The command does not change
the contract, login, vault, enrollment or recovery approval.

While the original credential works, have the account holder add a separately controlled recovery
credential and prove control from another device. Retain the original until a recovery exercise
confirms the same address and access to a pre-existing protected test record. For a different
policy mode follow that account's own recovery rules. Investigate undeployed addresses separately.
Do not rotate a common root based on a successful test of a single account.
