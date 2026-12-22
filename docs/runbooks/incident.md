# Home incident response and recovery

**19 December 2026 · A1202-H-25 and A1110-H-18 · operator rehearsal pending**

Use this for one estate’s Home, runtime, edge, vault and Home MCP. Check
[deployment ownership](../../DEPLOYER.md) and the private inventory first.
The recovery exercise below uses Generation 5. A development deployment
or an estate name cannot establish which contracts an account actually uses.
Treat an unknown chain, factory, generation or authority as a stop condition.

## First response

1. Open a restricted incident record. Record UTC time, detector, lost capability,
   last known good revision and block, affected estate and known scope. Use
   [private reporting](../../SECURITY.md). Keep contact details, keys, tokens,
   endorsements, subject maps, message bodies and raw logs out of Git.
2. Assign an incident lead, estate operator, independent verifier and recorder.
   The lead coordinates decisions and must not sign a response transaction.
   Contact the key-service operator for wrapping or custody failures and Town
   for shared RPC or naming failures. Record acknowledgements. Escalate through
   the private backup contact if the primary cannot be reached. No on-call
   schedule or delivered page has been verified here.
3. Treat unauthorized signing, access to private records or a shared issuer
   compromise as SEV-1. Page all affected owners immediately and appoint a
   lead within 15 minutes. For one lost credential or a failed recovery control
   without active misuse, appoint a lead within one hour (SEV-2). Escalate
   immediately if the scope grows. These are response targets.
4. Freeze affected releases, scheduled actions and automated retries. Preserve
   restricted provider audit records, deployment IDs, configuration version
   identifiers, queue positions, the last verified backup and any relevant
   receipts. Record the chain ID, block hash, factory, account and custody
   epoch privately. Confirm against the operator’s independent deployment pins.

## Contain the affected path

| Signal | Immediate action | Conditions to lift |
| --- | --- | --- |
| Unexpected signing, suspect session or broker key | Suspend affected issuance, signing, sponsorship and downstream acceptance. Cover direct Worker hosts, service bindings, active jobs and Vercel previews as well as the primary hostname. | Fresh sign-in to the original account works. Retired proof and pre-cutover session are refused at Home, runtime and affected relying services. |
| Missing records, failed unwrap, unknown binding or audit gap | Quiesce writes, withdrawals, rotations, retention and compaction jobs involving the affected store. Preserve audit evidence. Keep unrelated reads available only where authorization is proven. | The isolated restore below reconciles the gap and a controlled read succeeds. |
| Unexpected chain change or cross-estate failure | Stop affected submissions, preserve queued operations and notify Town and the governance signers. Check receipts before retrying. | Independent chain and role checks match. Reconcile every pending operation before admitting retries. |

Use the provider’s reviewed route and job controls. Changing a hostname alone
leaves internal work running. If isolation cannot be proved, keep the whole
affected service offline. Record which controls changed and who can undo them.
For a shared chain incident use the current Core procedures in
`docs/operators/runbooks/incident-response.md` and `pause-and-unpause.md`.
A guardian pause does not stop app access or cancel queued changes. Check
quorum and ability to lift first. A lift requires governance and the actual
timelock delay. Confirm governance and paymaster state independently.

## Replace access without losing the account

- **A working passkey.** Use **Security → Sign-in → Replace**. Confirm the
  current address and review the grant and module list with the owner.
  The old key approves the single change. Authenticate with the new key to
  update grant records. Verify the epoch increased once, kept grants work
  and excluded grants are inactive. Follow up on every warning.
- **A lost or compromised credential.** Use a separately enrolled survivor
  or the account’s authorized custody policy. Retire the old credential and
  review each grant afresh. Never carry standing permissions through loss
  automatically. With no proven recovery authority, preserve the account
  and escalate. Do not create a replacement account for the same person.
  See the [passkey rehearsal](../../specs/demo-passkey-recovery.md).
- **OIDC signing root or mapping.** Freeze enrollment. Follow the
  [namespace inventory](oidc-custody-recovery.md) and
  [original account procedure](oidc-original-account-recovery.md). Keep
  historical map entries, rotations and the restricted `OIDC_RECOVERY_APPROVALS`
  record. Verify every surviving account before enabling enrollment.
- **Broker or service access.** Inventory consumers before switching. Revoke
  compromised provider access, end active sessions, replace affected secret
  versions in their protected environments and promote a reviewed build.
  For a compromised broker, replace `BROKER_PRIVATE_JWK` and `BROKER_KID`
  together. Check the public JWKS at the configured issuer, refresh cached
  verifiers and require a new login. For a delegated service, revoke its old
  grant and obtain a new scoped grant from its owner. Check old access fails
  before restoring traffic. Record identifiers and results only.
- **Demo personas.** Isolate affected sign-in and signing. Replace compromised
  on-chain custody and reconcile the owning roster entry in the correct
  Vercel deployment. Extra rosters are additive. Do not delete the persona,
  its account or its records. Keep demo credentials out of a public launch.

## Back up and restore one estate

Use a private recovery host outside the checkout, a separately protected
recovery key and an independently retained checksum and capture register.
Agree the maximum acceptable data gap and recovery time with the estate owner.
Capture before migrations and rotations, after authorization changes and on
the estate’s scheduled cadence. Record a consistent cutoff across stores.
If writes cannot be frozen, preserve the intervening change log for replay.

| Preserve | Restore check |
| --- | --- |
| Vault D1 `DB`, encrypted objects, migrations, key bindings, withdrawals and spent nonces | Match counts, owner, exact case-sensitive key references, grant digests and revocation history. Obtain retained AKCS versions and the protected root through the key-service operator. |
| Runtime D1 `OPS`, `SUBJECT_SA_MAP`, recovery configuration, Home `AUTH_CODES` store and durable state including `InteractionsDO` and `HomeMcpStoreDO` | Reconcile identity history, app grants and record references. Preserve replay barriers. Do not reinstate expired or spent sessions, challenges or codes. |
| Runtime and vault `AUDIT_ARCHIVE` objects, audit state, pending tasks, budget and session stores | Verify archive integrity and continuity, accounting and completed operations against receipts. Keep restored jobs disabled until reconciled. |

1. Use the approved provider backup or application export for **each** store.
   Record resource and version IDs, time, counts, schema, verified digest and
   recovery owner. For non-exportable state, document the tested recovery
   mechanism or record a blocker. There is no complete estate restore command.
   Never rename Worker identities, Durable Object classes, bindings or migration
   tags to perform a rollback.
2. Follow [vault key durability](vault-key-durability.md) for the private
   directory and pinned configuration. From the repository root the first
   command **reads remote D1** and writes an encrypted inventory. Run it only
   for the authorized estate. Schedule the health check independently.
   A failed, missing or older-than-30-hour archive requires investigation.

   ~~~bash
   node apps/vault/scripts/archive-bindings.mjs capture "$PRIVATE_DIR"
   node apps/vault/scripts/archive-bindings.mjs health "$PRIVATE_DIR"
   ~~~

3. Recover a copy in isolation. Keep live bindings, outbound jobs, mail and
   signers disconnected. Check the digest against the independent register.
   On the protected, decrypted inventory with its adjacent checksum run
   the offline checks below. The SQLite rehearsal covers authorization
   records only. It cannot restore ciphertext or the key service.

   ~~~bash
   node scripts/verify-vault-key-bindings.mjs "$INVENTORY_FILE" "$VAULT_D1_ENV"
   node apps/vault/scripts/rehearse-key-bindings.mjs "$INVENTORY_FILE" "$VAULT_D1_ENV" \
     "$EXPECTED_SHA256" "$CHAIN_ID" "$DELEGATION_MANAGER"
   ~~~

4. Restore matching provider copies to separate recovery resources. Reconcile
   later withdrawals, spent nonces, custody changes and completed operations
   before enabling any access. A missing interval is a blocker. Use an
   authorized canary to read an existing encrypted test record through its
   original account and retained wrapping version. Verify its digest and
   verify a withdrawn grant cannot read it. Keep the source untouched.
5. After independent review, stage the verified release in dependency order
   across vault, runtime, edge, Home MCP and Home. Check each Worker’s
   `/health` on its reviewed origin. Inspect vault `auditRetention` and
   `auditPosture`, runtime `auditStore`, chain ID and factory, and Home MCP’s
   configured Home and signer. With an authorized runtime and matching vault
   in the estate inventory, the following **remote reads** check reported
   audit storage, retention and posture. Run from the repository root.

   ~~~bash
   A2A_URL="${REVIEWED_RUNTIME:?select the estate runtime}" pnpm exec tsx scripts/verify-aims-audit-store.mts
   A2A_URL="${REVIEWED_RUNTIME:?select the estate runtime}" pnpm exec tsx scripts/verify-aims-audit-posture.mts
   ~~~

6. Check authenticated read and consent flows. Resume one canary first,
   then normal traffic and finally jobs. On mismatch, isolate again and
   preserve both copies. A code rollback must keep the current data schema
   and revocations intact. Alert the private duty contact on failed or
   missing checks. Exercise a missed run and verify backup escalation.

## Exercise log and release decision

**19 December 2026 · Codex · local Home checkout at `9e60793f` with
concurrent app changes, including the rehearsal from `c0bf9689`.** From a locked
installation with Node 24, Chromium, Anvil and locally compiled Generation 5
artifacts, run the following with no hosted credentials.

~~~bash
node --test scripts/verify-vault-key-bindings.test.mjs \
  scripts/verify-oidc-recovery.test.mjs scripts/verify-oidc-enrollment.test.mjs
pnpm test:demo-recovery "$REVIEWED_FORGE_OUT"
~~~

All 31 synthetic inventory and enrollment checks and both isolated recovery
exercises passed. The Nathan fixture used virtual passkeys, a local chain,
a synthetic key service and an encrypted test record. It verified access on
the original account, explicit permission renewal, retired access refusal
and a separate planned replacement. A second exercise covered synthetic OIDC
root recovery. Core `6781b4eba` records the separate offline governance drills.

**Still required before launch.** Have the named operators receive a test
page, exercise this procedure on an authorized testnet with the intended
signer topology and restore a provider backup into isolation. Track the
actual data gap and elapsed recovery time. Record incident ID, UTC detection,
acknowledgement, containment, recovery, reviewer, environment, revisions,
block range, redacted proof references, failures, owners and deadlines.
Close only after the lead and verifier agree the estate is consistent.
Local tests cannot establish paging, real key custody or provider recovery.
