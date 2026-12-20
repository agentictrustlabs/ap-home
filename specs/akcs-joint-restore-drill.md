# Local AKCS and Home vault restore rehearsal

This adds a local, synthetic exercise to [vault continuity](vault-recovery-continuity.md)
and the [incident procedure](../docs/runbooks/incident.md) for D-P0-2 and
A1202-H-25. It changes no schema, provider, access policy or deployment.

## Invariants

- Run a reviewed AKCS binary with a new development protector, caller issuer
  and tenant. Use a fresh local PostgreSQL 16 database with no published ports.
  Keep fixtures disposable. Never accept a database URL, token, service endpoint,
  key file or backup from outside the exercise.
- The normal Home vault adapter writes two distinct synthetic records under
  one owner's envelope key. A separate authorized operator rotates that key
  between writes. Verify the versions and the tenant audit chain.
- Stop the service. Retain a local database dump and the encrypted records.
  Restore into a new database, reopen the original synthetic protector in a
  new service process and verify the same audit history before reading.
  A different development protector must not grant access to the restored data.
- Confirm the rotation-only caller cannot open an object. On first authorized access, the service must authorize each real unwrap for its recorded
  version. Match both prior payloads and unchanged encrypted records, require
  the vault audit writes and verify the extended tenant audit chain. Never log
  request bodies, tokens, keys, identifiers or database dumps.
- Measure from starting the replacement database until both cold reads and
  audit verification. Report timings and counts only, with explicit boundaries.
  Report the measured local duration separately from the estate recovery objective.

## Run

Use a Linux workstation with a local Docker daemon, a preinstalled
`postgres:16` image and the reviewed AKCS development binary built by its
operator. No image pull or live credentials are needed.

~~~sh
AKCS_DRILL_BINARY=/absolute/path/to/akcs pnpm --filter @ap-home/vault exec vitest run test/akcs-joint-restore.test.ts
~~~

The rehearsal uses the development protector and local SQLite migrations.
It cannot confirm cloud recovery, backup completeness, operator independence,
physical device access, or authorization to retire a real version. For an
estate, follow the incident procedure and independently verify each retained
version against every recovery point in the private inventory.

## Local rehearsal record

20 December 2026 at 00:01 UTC. The Home checkout was at `5b58668b` with the
drill added locally. The development binary reported AKCS 0.1.0. The exercise
used Node 24, PostgreSQL 16 and the Home vault adapter.

The source service stopped before the dump. A fresh database restored the
seven-event tenant history with the identical verified head. A different
development protector left the service sealed. Reopening the original
development protector allowed startup. The rotation-only caller received
HTTP 403, adding one audited refusal. The vault caller opened the original
two encrypted records on versions 1 and 2. Both payloads matched. Neither
stored object changed, and the service verified ten audit events afterward.

The focused run took 1,141 ms from starting the replacement database through
audit verification. A second observation during the vault suite was 1,132 ms.
No writes conflicted with this synthetic snapshot and no fixture records were
lost. The drill reopens a local protector. Restoration of a cloud-protected
root, intervening writes, withdrawals, paging and end-to-end recovery time
for the estate remain operator checks.
