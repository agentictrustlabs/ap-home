# Moving a chain's accounts to contracts generation 5

First used for Faithnet on 2026-12-28, on a copy of the chain. Nothing here writes to a live chain.

1. `inventory.mts <accounts.json>`: every account the factory made. A read that fails stops the run.
2. `owners.mts <accounts.json>`: who can sign for each account. Addresses only.
3. `governance.mts`: who holds the timelock seats now. Trust this, not the deployment record.
4. Copy the chain with `anvil --fork-url`, run `Deploy.s.sol` on it with the chain's own `ENTRY_POINT`, deploy `Generation5Bridge`, and approve the bridge as the governance contract.
5. `rehearse-moves.mts <folder> <bridge>`: moves every account on the copy and compares each with the live chain (owner, owner count, balance, name).

Result for Faithnet: 333 of 333 moved, 0 differences, 135 names kept. Not covered yet: records in the registries, permissions signed under the old manager, and the apps running against the new addresses.
