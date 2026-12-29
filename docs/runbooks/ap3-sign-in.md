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
