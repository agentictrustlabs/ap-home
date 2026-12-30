# AP3 sign-in

The direct [AP3 Home](https://ap3.agenticprimitives.net/) on hn-town (3436996) offers email and an Ethereum wallet. Google is conditional on the AP3 Worker configuration. The private sign-in registry binds the estate, origin and chain. Membership issuance and the person service have separate policies. An AP3 sign-in confers no AP1 membership or SaltExchange role.

## Release and provider checks

1. Compare the AP3 deployment with its own estate declaration and recorded Home build. Keep the existing passkey domain, D1 binding, email limits, mailbox receipt settings and private agent service. The hosted generator preserves `NEXT_PUBLIC_CREDENTIAL_METHODS=google,email,wallet` and `NEXT_PUBLIC_ACCOUNT_FIRST_HOME=1` only for the reviewed AP1 and AP3 combinations.
2. Verify that AP3's private gate and account runtime support Google and SIWE. Release the updated AP3 vault before enabling Google. Keep the existing custody keys. Verify that previously enrolled email and wallet accounts can still return.
3. Register the exact redirect `https://ap3.agenticprimitives.net/oidc/google/callback` on the approved Google OAuth client. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` together as encrypted bindings on `ap3-estate-home`. Keep them out of the build inputs, logs and repository. Home derives the callback from the canonical origin. An explicit mismatched redirect disables the button.
4. Open `/connect/private-agent` on the AP3 origin. Check that `enabled` is true and that `google` is false until the client is configured. The public options show configuration only. Verify the provider accepts the redirect and complete a sign-in with a test identity before declaring the Google rollout complete.

## Browser acceptance

- In a fresh browser session with a disposable EOA, choose **Continue with MetaMask or another wallet**. Confirm AP3 and the hn-town chain in the sign-in message. Cancel once to check that the session stays signed out. Approve a fresh challenge and confirm the reserved account. Repeat with the same wallet. The address must match and the wallet must never receive a transaction request.
- For Google, start at the direct Home root. Verify the host on return. Check cancellation, refusal of a replayed callback and return to the same agent on the next sign-in. Existing deployed users keep the ordinary session.
- For a fresh account read `eth_getCode` for the Smart Agent on hn-town before and after the check. Expect `0x`. Never put the OTP, signature, provider code, credential or session in test output. A personal sign-in cannot authorize a transfer. An app is authorized only by its own consent ([apps before deployment](ap1-private-agent.md#apps-before-deployment); AP3 has the same two settings, with its gate `ap3-estate-private-agent`).
- If Google is unavailable, leave the provider disabled while checking its client, callback and vault release. Retain the previous Worker versions for rollback and keep their matching bindings. No account bootstrap or key rotation is needed for this rollout.

## Salt Exchange private workspace

The [AP3 gate configuration](../../apps/agent-runtime/wrangler.private-agent-ap3.toml) keeps the 13 Salt Exchange operations and selects `profile-pair-v1`. The [runtime registration](../../apps/agent-runtime/src/workspace-playbook-readers.json) allows only `workspace.member.consent` for this issuer, client, chain, workspace and governor. It grants no role, playbook or work access. Seed Bible Reader keeps its separate `PRIVATE_APPS` registration. The Salt web, A2A and vault policies still decide access at the receiver.

1. Before release, compare the client with Salt Exchange’s `pnpm playbook:registration --estate ap3-estate` proposal. Check the exact callback, deployment pins, governor and operations against the web, A2A and vault policies. Verify the approved playbook digest, live service wire and replay-protection migration. Keep the gate private. Verify current membership grants on the configured chain before deploying Salt’s authority changes.
2. Verify both AP3 registrations before testing [restricted workspace consent](../integrations/restricted-workspace.md). Use private email or configured Google. The governor must already hold a plain member invitation for the exact reserved address and a current zero-value grant to read `vault:org.profile`. Expect Home to refuse review when the invitation is missing, expired or addressed to someone else. This applies even to the Salt invitation claim action.
3. Check all 13 actions at Home. **Join** records ordinary membership only after explicit approval. **Renew** refreshes the temporary read of `vault:member.profile:<governor>` for the same active membership. A Salt listing claim, donor appointment or estate credential cannot substitute for the governor invitation. Check donor appointments separately.
4. Verify a signed member read and denial after withdrawal. Confirm the personal account has empty code before and after. Withdrawal ends the workspace session while leaving membership in place. To stop this integration, disable its receiver policies, remove the AP3 Salt client and remove its matching runtime consent row. Preserve other clients, the FaithNet registration and the private ledger.

Run the invitation, renewal, withdrawal and registration checks locally with disposable records.

```sh
pnpm --dir apps/agent-runtime exec vitest run test/ap3-salt-workspace.test.ts test/workspace-registration.test.ts test/reserved-workspace.test.ts test/workspace-invitation.test.ts test/reserved-apps.test.ts
```

### Recover a governor that cannot store invitations

An active steward can open **Agents**, locate the governing organization and choose **Enable storage (steward)**. Verify the exact governor address. Its interactions status must report both `current` and `deliveryGranted` as true before inviting a reserved address. A working Discussions page alone does not establish delivery. An invitation is usable only after Home confirms storage. Check that result before repeating any approval.

On AP3, the runtime uses `INTERACTIONS_SERVICE_SA` for delivery as well. The [Home build](../../estates/ap3-estate.home-build.json) names that service for both independently scoped grants. Changing the delivery service requires reviewing the runtime delegate, rebuilding Home and verifying existing grants. Keep the Seed Bible Reader `APP_STEPS` registration across runtime releases with `--keep-vars` while it is managed outside the runtime template. Verify the live bindings before and after release.
