# Recovery readiness in Home Security

Security and Sign-in show what the current account can demonstrate. The account's custodian count includes passkey identities. Convert the raw counts into separate passkeys and external custodians once, before joining labels. Neither contact channels nor labels establish signing authority.

For verified self-governed accounts with one credential, offer the existing passkey or wallet enrollment control by an in-page link when device management and the corresponding sign-in method are enabled. An operator who offers only social or email sign-in must validate a secondary sign-in method separately before enabling it. Enrolling stays a separate, explicit ceremony with the existing authorization checks. Keep the original and test a separately controlled spare against the same Home address. Even multiple registered credentials cannot establish independent access. No trust in a specific trustee arrangement follows from a policy mode. Treat missing, inconsistent or unsupported reads as unverified and avoid suggesting recovery is available.

Test raw count conversion, each guidance state and enrollment destinations with synthetic data. No new sign-in requirement, automatic enrollment, account changes, recovery operation or live probe.

## Optional backup passkey pilot

Set `NEXT_PUBLIC_CREDENTIAL_METHODS=google,email,passkey` at build time for the pilot. The default remains Google and email. Use the same Home origin for enrollment and for testing the spare. Keep the primary credential and the original session available. Give each new spare a distinct authenticator handle so that adding a backup cannot overwrite an existing one. Only a confirmed link to the existing Home completes registration for sign-in. If the on-chain transaction succeeded but linking failed, report both facts and retry only the link for that account and credential. Keep the original sign-in method available.

The self-service backup action uses an unrestricted WebAuthn chooser on that origin, even in a fresh browser. It sends the credential digest and assertion for a fresh broker challenge with `linkedOnly: true`. A missing or denied link cannot enter account creation or another sign-in flow. Show the resolved address to compare with the original before opening Home. Existing named sign-in and relying app curation remain separate. Test with an isolated demo person and no live application data.
