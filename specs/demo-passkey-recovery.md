# Recover an existing Home with a secondary passkey

The pilot adds passkeys to Google and email in an explicit development configuration. Keep the existing credential until a different browser demonstrates a fresh sign-in to the same account. A backup login must use one unambiguous link on this chain. It must never bootstrap, derive a replacement address, choose between several people, or accept an expired challenge. Check both current on-chain membership and a signature by the named credential before issuing a session.

A passkey session and remembered sign-in retain the digest of the authenticating passkey. Check current custody each time either is accepted. Refuse a retired credential, missing binding, different chain or unavailable authority. A legacy cookie without a verifiable credential requires a fresh sign-in. Existing social sign-in remains available.

## Development exercise

Use Nathan's development demo flow with fresh, disposable local keys and the latest account contracts. Keep the person account separate from organizations. The first browser signs in as Nathan. A second browser uses WebAuthn on the same host with its own authenticator. Use the original credential to approve enrollment and confirm the link. Remove browser storage and close the first browser before testing backup sign-in. Never copy the original browser session or private key to the second browser.

Record an encrypted item and a restricted delegation before simulating loss. Check the original address again after losing the first browser. On retirement, old signatures and sessions must stop working. Preserve the original record and review permissions before reissuing any invalidated grant. Revoke the passkey with a separate surviving credential and check a fresh challenge, cached session and remembered sign-in again. Use only local application handlers, a test key service and a loopback chain. No credentials, assertion bodies, roster data or browser profiles belong in reports.

This exercise is separate from restoring the OIDC root, testing a physical authenticator and recovering through the estate key service.

## Run the checks

Use Node 22.18 or later, a frozen workspace install, the Chromium version installed by Playwright and Anvil with Osaka support. Compile the generation 5 contracts with Foundry in the contracts workspace. From the Home repository root run the following with that compiled output directory.

~~~sh
pnpm test:demo-recovery /path/to/packages/contracts/out
~~~

The command runs the browser and vault exercise followed by a separate synthetic OIDC root recovery exercise. Both must pass. Ordinary unit runs skip these two exercises when the compiled outputs are absent. The command never requires a demo roster, real keys, browser session, live RPC or access to the operator's data.

The browser exercise uses the Home client and route handlers. The test replaces the sponsored transaction relay with a local EntryPoint submission. Two independent Chromium profiles simulate devices. The authenticator is virtual. Before the primary signer is retired, the original grant must still work and its data must remain intact. After retirement, require both Home and the runtime to refuse old sessions. Reapprove the same site and vault permissions explicitly and check revocation again.

## Planned passkey replacement on generation 5

When the original passkey still works, the person can review their standing grants and choose which to keep. Require a complete inventory of apps, agent grants and kept modules before asking for approval. Only replace a passkey on a verified self-governing account using this ceremony. A lost credential follows the recovery path above, with no automatic reapproval.

Keep the old signer selected until it signs the single operation that adds the replacement, retires the original, reapproves the selected digests and revokes excluded grants held by Home. After confirmation, index the new passkey through the on-chain claim route and request a fresh proof using that exact credential. Only a session on the original account can update grant pointers and lineage. If sign-in or record updates fail after confirmation, report the change on chain and the unfinished steps separately.

The isolated exercise uses a third browser profile for planned replacement. Verify the custody epoch advances once, a selected standing approval survives, a selected key-signed grant is reissued on the same terms, an excluded approval expires and a disconnected app’s grant is revoked on chain. Confirm that Home and the runtime accept the replacement and reject the retired credential. Check a new approval from the replacement afterwards. The local relay, grant audit and lineage store are test fixtures.

## Operator pilot

Build a private, independent development Home with `NEXT_PUBLIC_CREDENTIAL_METHODS=google,email,passkey`. Use one origin for both devices. Use only disposable accounts on this estate. Do not add a personal passkey to a shared demo account.

1. Choose **Demo people → Nathan → Security → Sign-in → Add a passkey** on the pilot. Confirm the original address and leave the initial sign-in available. Approve creation with the currently held credential. If the link failed, retry the sign-in link without creating another passkey.
2. In a clean browser on the backup device, choose **Use a backup passkey**. Compare the full address with the original before continuing. Check that previous permissions and a designated test record are available.
3. A shared demo cannot demonstrate separate human control. Before any real retirement, verify the owner's independent access to the original account with a physical device and a restore test using the estate's retained wrapping key. Keep the original root, factory and keys until those checks pass.
