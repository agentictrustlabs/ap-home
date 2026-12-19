# Home vault recovery inventory

An encrypted vault object depends on its owner's stored key reference and signed authorization. Preserve the exact
case of every reference. The inventory also carries withdrawal and replay history. Treat every file as sensitive,
keep it outside Git and restrict access to recovery operators. Never paste rows into tickets or logs.

## Check a private copy offline

Use a Unix host with Node.js 22.13 or later. Put the JSON and its original adjacent checksum file in a private
directory owned by the operator. Use mode 0700 on the directory and 0600 on each file. Compare the checksum with a
separately retained, trusted copy from the same estate and capture. Do not regenerate a missing checksum.

~~~bash
node scripts/verify-vault-key-bindings.mjs "$INVENTORY_FILE" "$VAULT_D1_ENV"
~~~

This command reads only local files. It exits nonzero on a failed or partial query, wrong estate label, missing or
duplicate records, missing binding fields, inconsistent authorization owner, inconsistent withdrawal state or file
checksum mismatch. A successful run reports counts of bindings, revocations, spent nonces and legacy bindings.
An empty binding table requires manual review. A legacy binding can have a null authorization digest. Include these
rows in the recovery review and retain the original signed envelopes.

A checksum detects changes relative to the recorded bytes. Anyone able to replace both files can replace the
checksum too. Verification cannot establish source identity, signature validity, key availability, freshness,
coverage of every encrypted object or the ability to restore service. Earlier single-table exports lack the
counts and revocation history needed here. Preserve them as partial evidence and obtain the missing state from an
independent source.

## Capture procedure for an authorized operator

The following procedure reads a **remote** database. Confirm the account, estate, database mapping and migration
0016 in the operator's private configuration before use. The public source archive omits live Worker settings.
Set the environment variable to the reviewed Wrangler estate. The script refuses an omitted or undeclared estate.
Without an explicit output directory it uses the operator's private Home data directory under
~/.local/share/ap-home/vault-key-bindings.

~~~bash
VAULT_D1_ENV="$REVIEWED_ESTATE" bash scripts/export-vault-key-bindings.sh "$PRIVATE_DIR"
~~~

One read-only SQL statement captures the row counts, timestamp and rows of vault_key_bindings,
vault_key_revocations and vault_key_revoke_nonces. The JSON remains the raw successful Wrangler result.
Each entry has a kind and a JSON string payload. The inventory header records version 1. Retain the separate
.sha256 file with the JSON and an independent copy of the checksum. The exporter checks the snapshot before
publishing the files locally. Investigate any failure and preserve the last successful capture.

Assign an operator and a backup operator. Set a capture interval and maximum acceptable age based on the service's
recovery requirements. Capture again after enrollment or revocation changes. Monitor completion, independent
versioned retention outside the primary provider, missing or stale copies and significant count changes. The manual
exporter does not schedule or replicate. The scheduled AKCS procedure is below.

## Recovery decision

1. Hold vault access during recovery. Establish the latest trusted recovery point and compare its timestamp and
   counts with independently retained operational records. Run the offline check on the retrieved copy.
2. Rehearse in an isolated environment with the matching schema. Preserve withdrawal records and spent nonces,
   including changes made **after** the capture. Reconcile them before any binding can become usable. If the
   latest revocation state is uncertain, keep affected access disabled.
3. Check that encrypted objects have the expected bindings. Use the normal vault verifier and custody procedure for
   authorization checks. Resolve discrepancies with the owner. Never infer a case-sensitive reference from an
   address or silently substitute a new key.
4. Require a separate reviewed recovery decision before changing an operating database. Record the exercise date,
   recovery point, counts, exceptions and responsible reviewers in private operational records.

For a local regression run, use Node.js 24 and the synthetic fixture. The test executes the read statement against
an in-memory SQLite database and replaces the provider command with a local stub.

~~~bash
node --test scripts/verify-vault-key-bindings.test.mjs
~~~

## Prove that the authorization records can be restored offline

Run the rehearsal on an isolated host with the reviewed Home dependencies installed. Use a
protected copy of the inventory and its adjacent checksum. Obtain the expected SHA-256 and
capture time from the independent recovery log. Verify the selected chain ID and delegation
manager against the operator deployment record. Do not supply secrets as arguments.

~~~bash
node apps/vault/scripts/rehearse-key-bindings.mjs "$INVENTORY_FILE" "$VAULT_D1_ENV" \
  "$EXPECTED_SHA256" "$CHAIN_ID" "$DELEGATION_MANAGER"
~~~

The command loads tables 0008 and 0016 into a new memory-only SQLite database. It compares
every restored field with the input, recomputes the stored authorization hash and verifies
available deployment digests. It neither fetches encrypted objects nor contacts a signing
service. Older records without a digest remain visible in the legacy count. A missing
digest alone does not prove a previous contract generation. Never fill these values from
a guess, erase older grants or weaken the live verifier to make a replay pass.

If any count, stored hash, digest or field differs, stop. Inspect the original operator
record and signer history. Keep the working estate untouched. If the only checksum came
from the snapshot itself, classify the run as a consistency test only. An empty revocation
table needs independent confirmation of history and changes after capture.

Finally, compare retained object owners with the same estate's binding inventory using
aggregate counts. A matching owner can have an expired, withdrawn or unusable grant. Use
the approved recovery environment to demonstrate authenticated read access to an existing
protected test object through the original account and to reject an unauthorized read.
Retain only redacted proof. This requires separate access and cannot be inferred from the
in-memory rehearsal.

## Schedule encrypted AKCS inventory copies

This is for current AKCS deployments. The alternative GCP adapter remains available for future deployments.
A custody change requires fresh authorization on the existing account with the same vault and exact key
reference. A normal rebind cannot move data to a different key. Keep every key version that protects retained
objects and reconcile the key service database, its protected root and encrypted object backups separately.
A binding inventory contains none of them.

1. Use a private host outside the primary provider with Node 24, the locked vault installation, GnuPG 2.4
   and a read-only operator identity where supported. Pin a reviewed checkout with the correct Wrangler DB,
   chain ID and manager. Prevent automatic updates to the service code. Run from a private working directory.
2. Create an owner-only directory outside the checkout. Save only the recovery operator's exported public
   encryption certificate as `recipient.gpg`. Check its fingerprint out of band. Never provide the private
   key or a signing credential to this job. For production keep recovery keys on a separate protected system.
3. Write `config.json` with `estate`, numeric `chainId`, `manager`, `recipientSha256` and `wranglerSha256`
   (lowercase SHA-256 of the public certificate and vault Wrangler file respectively), and `minimumBindings`
   from an independently checked enrollment inventory. Use 0700 for directories and 0600 for files.
4. Schedule the first command daily and the second from an independently monitored check. Use an exclusive
   service instance. Check after any enrollment or withdrawal and repeat the capture when the history changes.

~~~bash
node apps/vault/scripts/archive-bindings.mjs capture "$PRIVATE_DIR"
node apps/vault/scripts/archive-bindings.mjs health "$PRIVATE_DIR"
~~~

The capture verifies a fresh inventory, reconstructs it in memory, checks previous key references and replay
history and publishes an encrypted file and a private receipt together. It fails on regressing history.
Health checks the newest archive digest and requires a recovery point within 30 hours. A stopped host cannot
monitor itself. Alert on a failed or missing run. Check capacity and credential renewal. Keep copies versioned.
A receipt includes stable hashes of sensitive metadata. Protect it as private data, retain its own digest
independently and reconcile the full history before accepting a restored copy. Local hashes alone prove no provenance.

On an isolated recovery host verify the receipt against that separate record and check the ciphertext SHA-256
against `encrypted`. Decrypt `inventory.gpg` with GnuPG into a new private file with no overwrite. Use `original`
from the trusted receipt as both expected SHA-256 and the content of its .sha256 file with a trailing newline.
Run the offline rehearsal above. Verify later revocations before activation. A failure calls for investigation,
never deleting the last known copy or replacing the original key.

## Reconcile retained AKCS versions before rotation or retirement

The binding archive alone cannot answer which AKCS key versions still protect
records. Check the active estate and every retained recovery point, including
older snapshots. Use a private isolated restore with ordinary vault writes and
outbound jobs disabled. Never export key material into this inventory. The
tools below perform no provider calls, restorations, mutations or deletions.

1. Confirm the chain, tenant, vault server and estate against the private
   deployment configuration. Generate one SQL statement using the first
   command below. Execute it on each restored vault database through the
   operator's read-only SQLite tooling. Save one private JSON file per snapshot.
   The expected result is a single-element array containing an object with
   `success` set to true and `results` set to the returned rows. The query
   counts all AKCS ciphertext including soft deletes and omits historical Google
   Cloud KMS rows. A missing binding is a failure. Keep all metadata private.
2. Independently confirm restoration of the protected root and service database
   in the isolated recovery environment. Compare the required versions with
   the restored tenant's key inventory. For each version, demonstrate a cold
   read of an approved prior test record through the original account, keeping
   normal authorization and audit checks active. Record a private receipt of
   the decision, version, date, result and responsible operator. Include a
   denied access test. An unavailable version or a missing test record requires
   investigation. Do not create a new envelope to simulate an old one.
3. Assemble a local review file from the evidence. This is the review format
   used by the script. It does not represent a provider API. Keep snapshots
   and the review file together in an owner-only directory outside Git.
   Set directory mode 0700 and file mode 0600. Place each file's lowercase
   SHA-256 plus one newline in its adjacent `.sha256` file. Pin the review
   file's digest separately in the independent operator log.

~~~bash
node apps/vault/scripts/verify-retained-versions.mjs --query "$ESTATE" "$CHAIN_ID" "$SERVER_ID" "$TENANT"
node apps/vault/scripts/verify-retained-versions.mjs "$REVIEW_FILE" "$REVIEW_SHA256"
~~~

The following example uses placeholders for operator receipt digests. Replace
each with a distinct, independently reviewed 64-character lowercase SHA-256 value.
Include each required owner, key and version combination exactly once in
`versions`. Include a file and digest for each retained point in `snapshots`.

~~~json
{
  "schema": "akcs-restored-versions-v1",
  "estate": "test",
  "chainId": 31337,
  "server": "demo-mcp",
  "tenant": "local",
  "rootRestoreReceipt": "<root-restore-receipt-digest>",
  "databaseRestoreReceipt": "<database-restore-receipt-digest>",
  "snapshots": [{ "file": "before.json", "sha256": "<inventory-digest>" }],
  "versions": [{
    "owner": "0x1111111111111111111111111111111111111111",
    "ref": "akcs:vault-kek:0x1111111111111111111111111111111111111111",
    "keyId": "fixture-key",
    "version": "1",
    "retained": true,
    "availableForUnwrap": true,
    "restoredReadReceipt": "<approved-read-receipt-digest>"
  }]
}
~~~

A pass checks metadata consistency and coverage of the supplied snapshots only.
The script cannot attest receipt authenticity, provider state, operator authority,
backup completeness or actual decryption. Independently check each receipt,
verify retention and deletion controls and monitor the backup schedule. A pass
does not authorize destruction of a version. Retain previous copies on any error.

Rehearse locally with synthetic data only.

~~~bash
node --test apps/vault/scripts/verify-retained-versions.test.mjs
pnpm --filter @ap-home/vault exec vitest run test/retained-akcs-versions.test.ts test/required-vault-audit.test.ts
~~~
