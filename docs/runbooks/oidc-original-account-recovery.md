# OIDC custody root loss or change

An operator can coordinate recovery. Only a surviving credential that already
controls the original Smart Agent can authorize the recovery transaction.
A matching backup, an OIDC login or an approval document cannot do that.
Keep incident status open until the independent checks below are complete.

## Stop and assess

1. Suspend affected logins, issuance and writes. Preserve the original root,
   configuration, recovery records, audit evidence and encrypted backups.
   Revoke existing broker and relying sessions, refresh credentials and cached
   access. Record a UTC cutoff in whole Unix seconds after the suspension.
   Keep issuance suspended through activation. Never backdate the cutoff.
2. Follow [the inventory procedure](oidc-custody-recovery.md). Reconcile every
   resident and historical account. Preserve the current chain, factory, account,
   subject digest and rotation. Do not enroll a returning person as a new subject.
3. Prefer restoring an intact, uncompromised original root under the existing
   controls. Verify every active prediction independently before reopening.
   A suspected compromise requires credential retirement and incident review.
4. If restoration is unavailable, establish a separately held, previously enrolled
   credential on the original deployed mode-0 account. Independently verify the
   resident, factory prediction from the original custodian at salt zero, chain,
   deployment, current custody epoch, survivor control and replacement derivation.
   Verify a fresh signing challenge from both the survivor and the replacement.
   Confirm the replacement was derived by the reviewed operator environment
   for this exact subject and rotation. Do not put root material, identity
   plaintext, signatures or session tokens in a proposal.
5. **Stop without a survivor.** An undeployed account, missing enrollment,
   governed account, ambiguous credential history or unverifiable operator record
   needs separate resolution. This procedure covers one replacement of the
   original custodian. It cannot recover a second unrelated lost custodian,
   reset a subject's rotation, switch factories or recover a governed account
   outside its own policy. Plan any estate-wide root change across every affected
   account before altering the root. Unresolved residents remain blocked.

## Private approval and unsigned preparation

Keep evidence outside source control in 0700 directories with 0600 files.
Use an independently approved deployment record and externally retained
SHA-256 pins. The fictional shape below uses the existing subject digest and
the expected **post-retirement** custody epoch as a decimal string. Require a
positive epoch, an unchanged rotation and generation 4 or 5. Account and
credential addresses must be distinct across entries. The original address
is the original OIDC custodian, never the surviving backup credential.

```json
{
  "version": 1,
  "chainId": 31337,
  "factory": "0x1111111111111111111111111111111111111111",
  "generation": 5,
  "sessionsAfter": 1767225600,
  "entries": [{
    "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "account": "0x2222222222222222222222222222222222222222",
    "original": "0x3333333333333333333333333333333333333333",
    "replacement": "0x4444444444444444444444444444444444444444",
    "rotation": 0,
    "epoch": "1"
  }]
}
```

Prepare one unsigned SDK batch per proposed account from the complete current
factory baseline. An independent reviewer must confirm the proposal, the
baseline and their exact byte digests. A partial proposal cannot establish
estate-wide readiness. Work in a new private directory for each proposal.

```sh
node --import tsx scripts/prepare-oidc-recovery.mts "$ESTATE" "$CHAIN_ID" "$FACTORY" "$GENERATION" \
  "$SUBJECT_COUNT" "$BASELINE_SHA256" "$APPROVAL_SHA256" "$BASELINE" "$APPROVAL"
```

The command creates `unsigned-recovery.json` beside the approval once. It
does not authenticate reviewers, check a live chain, sign, submit or activate.
Verify the account, addresses, gas policy and decoded calldata independently.
The transaction adds the replacement custodian, removes the original and
revokes all approved digests. This intentionally invalidates prior approvals
and can expel modules. Review dependent grants and downstream recovery before
authorizing the operation. No other calls, transfers or re-approvals belong in
the batch. Leave the survivor in place.

## Authorization and activation

1. Obtain separate authorization for any real change. The survivor signs the
   reviewed account operation using the estate's normal account and EntryPoint
   controls. Verify successful execution and finality, account continuity,
   the removal, the replacement, the survivor and the exact resulting epoch.
   Stop on an unexpected receipt or failed read. Never edit the map to fit it.
2. After independent approval, activate the reviewed JSON as a private runtime
   binding named `OIDC_RECOVERY_APPROVALS`. Keep it out of public config, client
   environment variables and logs. Preserve earlier approved entries when
   preparing a later manifest. The cutoff applies to all listed accounts.
   Changing or clearing these records can lock people out. A later credential
   retirement changes the epoch and requires fresh review. Pin and back up the
   protected configuration separately from the signing root.
3. Verify the original identity, fresh ES256 broker session, current challenge
   signature through ERC-1271, denial of the retired credential and denial of
   every pre-cutover token. The runtime compares the original factory prediction
   and stored account, derives the replacement from the configured root, and
   reads deployed custody at a fresh block. Its Home and relying token gates
   check the cutoff and live authority. Invalidate other session stores separately.
   No normal first-use enrollment runs while recovery settings are active.
4. Reconcile the entire active cohort and historical inventory. Keep the original
   baseline. The ordinary same-root rederivation check is insufficient after
   an approved replacement. Record original prediction, deployed account,
   replacement proof, approved exception and independent review separately.
   Verify authorization and decryption of a pre-existing vault record through
   the [separate vault procedure](vault-key-durability.md). Check linked
   organizations, purses, dependent signatures and recovery contacts separately.
   Do not infer control of any other identity. Reissue only reviewed grants.
5. Reopen only after independent approval. On discrepancy suspend access,
   preserve records and use the surviving credential under a separately reviewed
   plan. Returning the old root cannot reverse a credential retirement.

## Isolated exercise

Run the first command with the Home dependencies. For the second, point
`OIDC_DRILL_FORGE_OUT` at the reviewed local generation 5 Forge output directory
and put Anvil on PATH. Without that variable the chain exercise skips.

```sh
node --import tsx --test scripts/prepare-oidc-recovery.test.mts
OIDC_DRILL_FORGE_OUT="$REVIEWED_FORGE_OUT" pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/custody-oidc-recovery.test.ts test/oidc-recovery-anvil.test.ts
```

The exercise starts a disposable loopback-only chain with random accounts.
It uses a local broker key, synthetic identity and credentials, a real account
factory and EntryPoint, and in-memory storage. It verifies fresh account
signatures before and after recovery and revokes the replacement to prove
denial. It uses no external identity provider, hosted key service, production
configuration or live backup. It does not establish access to any deployed
account or prove vault recovery.
