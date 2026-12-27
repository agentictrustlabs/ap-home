# Account-only Email Verified

A second form of Email Verified. The estate's issuer **account** signs it (`did:pkh`), and anyone can check it with the chain
alone. No website of the estate's is asked. It stands beside the web-issued Email Verified and never replaces it.

It is **off for every estate** until `ACCOUNT_EMAIL` is set. This page is the procedure for one estate and a short list of
residents.

## What approves it

| | Existing credentials | This one |
| --- | --- | --- |
| Standing approval | S | S2, made and ended apart from S |
| Covers | member and web-issued email | one type and one policy, one key id, one evidence rule |
| Runs for | 30 days | at most 7 days |
| Signed by | the P-256 issuing key | the issuer account's custodian key |

S2 cannot name residents. The approver, the authority, the signer, the runtime and the issuer's vault each hold the list and
each refuse a person who is not on it. A missing, malformed or ended list, or a missing or ended S2, issues nothing.

One mailbox code opens one credential of either form. A person who has just received the web-issued one needs a second code.

## Who signs what

| Signature or call | Made by | Only after |
| --- | --- | --- |
| The child of S2, for one credential, 5 minutes | approver key A, in the approver Worker | the list, the exact type and policy, the code, the town's accreditation |
| The credential (EIP-712) | the custodian key, in the runtime (`AccountEmailKeyHolder.sign`) | the authority, the signer and the runtime each checked the child, S2 on chain and the list |
| `timestamp(commitment)` | the issuer account | the runtime rebuilt the commitment from a credential it recognises |
| `setSuspended`, `revokeOffchain` | the issuer account | the operator's status token, and a credential this path signed |

**The limit of this.** The key service will sign `EIP712` with the custodian key for the runtime's caller without asking for
evidence, and the runtime already had that caller. So the approval is enforced by our code, not by the key service. Whoever can
deploy the runtime, or take its key service token, could sign without an approval. That was so before this path existed.

## Settings

| Worker | Setting | Kind |
| --- | --- | --- |
| approver, authority, signer, runtime, vault | `ACCOUNT_EMAIL` (the same text) | secret |
| signer | `ACCOUNT_EMAIL_KEY_TOKEN` | secret |
| signer | `ACCOUNT_EMAIL_KEY` → the runtime, entrypoint `AccountEmailKeyHolder` | service binding |
| Home | `ESTATE_ACCOUNT_EMAIL = "true"` | variable |

`ACCOUNT_EMAIL` is public facts and digests. It is a secret so that the list is in no repository. A listed address can still be
confirmed by someone who has the text and guesses the address.

## Install, in order

Use a private folder outside the repository. `…` stands for the flags of the first command.

1. **Preflight. Reads only.** S2 is made here once, and its seven days start here, so make it on the day.
   ```
   pnpm exec tsx scripts/account-email.mts preflight --estate <id> --town <town folder> --rpc <reader> \
     --registry <CredentialStandingRegistry> --custodian <issuer custodian> --dir <private folder>
   ```
   Read every line. Stop on any `FAIL`.
2. **Settings.** `… settings --residents-file <one agent address per line> --days 7`. It writes three files and prints none.
3. **Deploy the code with nothing set:** vault, runtime, approver, authority, then signer. The runtime must be before the signer,
   whose binding names its entrypoint. For the binding, set `"accountEmail": true` in `estates/<id>.issuance.json` and
   generate the signer's configuration again. Check that the existing credentials still issue.
4. **Set the secrets:** `ACCOUNT_EMAIL` on the vault, runtime, approver and authority; `ACCOUNT_EMAIL_KEY_TOKEN` and
   `ACCOUNT_EMAIL` on the signer. Pipe each from its file. Nothing can be issued yet: S2 is not approved.
5. **Approve S2.** One operation from the issuer account to itself. Run `… approve` and read it, then
   `… approve --send <S2 digest> --send-rpc <chain>` with `AKCS_RUNTIME_TOKEN` set.
6. **Turn it on in the Home:** declare `ESTATE_ACCOUNT_EMAIL` as `true` and deploy the Home.
7. **One listed test resident:** ask for a code on the new item, and check that the web-issued card has not changed. Then
   suspend, reinstate and revoke that credential.

## What the person can take away

**Download credential** on the item gives one JSON file: the signed credential, the salt that opens its commitment on chain,
and the agreement document it names. That is all a verifier needs, with a node of the chain. The agent checks the credential
again first and hands over nothing that is suspended, revoked or ended.

## Suspend, reinstate, revoke

```
POST https://<runtime>/ops/account-email/status     Authorization: Bearer <ACCOUNT_EMAIL_STATUS_TOKEN>
{ "member": "0x…", "act": "suspend" | "reinstate" | "revoke" }
```

`{"state":"final"}` is done. `{"state":"pending"}` is not known yet: send the same again. It works after S2 has ended, as long as
`ACCOUNT_EMAIL` stays set. **Revoke what must be revoked before you remove `ACCOUNT_EMAIL`.**

## End it

- **At once:** `… revoke --send <S2 digest> --send-rpc <chain>`. It ends S2 and leaves S. Every layer then refuses.
- **Without a transaction:** delete `ACCOUNT_EMAIL` from the approver, or let the list or S2 end.
- **Take the item away:** set the Home's variable to `false`.
- Credentials already issued stay valid until they end (30 days) or are revoked. Ending S2 does not revoke them.

## After a change of custodian

The custody epoch changes, so S2 no longer counts as approved and every layer refuses. Credentials signed under the old epoch are
judged by the verifier at the block of their anchor.

Before a change of custodian, and before an upgrade of the issuer account's code, revoke the credentials that should end. The
status act recognises only credentials signed by the custodian, and under the agreement, that `ACCOUNT_EMAIL` names. To act on
an older one, set the older `ACCOUNT_EMAIL` again for that act. Then do the procedure again with a new S2.

## Notes for the operator

- The account's operations share one nonce sequence with the estate's status publication. If both send at the same moment, one
  waits or answers `pending`; ask again.
- The end-to-end test needs Foundry's `anvil`: `pnpm --filter ./apps/agent-runtime exec vitest run test/account-email-chain.test.ts`.
  Without `anvil` it is reported as skipped.
