# OIDC account continuity · D-P0-1

Keep spec 441 D4's separate person-custody root, the existing derivation and the
chain/factory-scoped subject key. Production login and derived token storage may
use an independently enrolled binding only. A missing row cannot distinguish
first login from a lost map. Neither path may fill, replace or repair it. Reject
unavailable storage, invalid scope, malformed identity data, drift and invalid
account addresses before returning a custody identity or storing tokens.
Use bounded errors. Preserve first-use behavior on development estates.

Require an offline, independently pinned enrollment delta and a complete check
against the prior map. Never authorize a reset through enrollment. An explicit
empty baseline is appropriate only for a separately verified new estate. Test
with synthetic subject and account records and no key or network access.

Keep recovery blocked after a root change. A matching inventory does not prove
retention of the original key, on-chain control, an intact Vault or the authority
to change custody. Follow the OIDC recovery runbook before approving any rollout.

## Offline factory and history evidence

Verify the complete namespace separately from the current factory. Pin the
snapshot digest, estate, chain, factory and counts for active, chain-only and
unscoped keys. Require a nonempty active population. Reconcile the original
key/value pairs with the three baseline and restore inventories and every row
of the isolated SQLite restore. Reject unknown formats and mixed scopes. Keep
historical rows unchanged, including different accounts for the same subject
across generations. Count subjects without an active binding separately.

For an existing estate, compare proposed additions against the pinned full
namespace as well as the current factory baseline. Hold any previously seen
subject or account for explicit review. An inventory match cannot authenticate
an approval, prove an independent derivation or key possession, demonstrate
account access or authorize a write. Keep the tools offline, with owner-only
evidence outside source control and aggregate output. Test with synthetic data.
