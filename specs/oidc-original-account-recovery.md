# D-P0-1 · Recover control of the original OIDC account

The current scoped account binding is immutable during recovery. Subject root
loss does not give an operator authority to replace a person's account or sign
for it. Restore the identical root where possible. Otherwise require a surviving
credential previously enrolled on the deployed account, an authorized account
recovery transaction and independent review. With no surviving authority the
operation is blocked. Do not use an alternate master to register the person again.

For generation 4 or 5, allow an operator to activate a private, versioned recovery
approval only after the original account admits the new subject custodian and
retires the old one. Match the exact subject digest, rotation, chain, factory,
generation, current account binding, original factory prediction and custody
epoch. Require the replacement signing address to derive under the configured
root. Check contract code and both credentials at a fresh block on every use.
Reject failures and ambiguous entries. Never rewrite the original map or let
the replacement's prediction open a new account. Block redeployment and recovery
of unrelated managed accounts or purses through the person approval.

Require fresh broker sessions after the cutover and reject recovered-account
sessions after credential retirement or epoch drift. Keep ordinary development
enrollment unchanged. Recovery is opt-in through private deployment configuration,
never request data. Rehearse without external services, real credentials or
production state. Use synthetic signing keys, actual account and SDK operations
on an isolated chain, positive and denied login and signing tests, and verify
continued control of the same account. Vault recovery requires separate proof.
