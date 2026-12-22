# Home browser deployment selection

Require a positive chain ID from the build or an injected manifest. Reject chain
84532. Use the pinned generation 4 records only for Faithchain (34348) and
Hopechain (34349). An injected manifest must identify the same chain and declare
a numeric generation. Generation 5 is current. Generation 4 is limited to those
two development chains and local Anvil (31337).

Preserve same-generation development overrides and omitted fields. Never inherit
addresses across generations. A standalone deployment must supply the account,
entry point and delegation addresses required by local provisioning. Validate
consumed addresses and typed registry maps. Compute the spec 311 epoch from the
final four authority addresses and reject a conflicting injected epoch.
Operators still verify the manifest and on-chain code.

For generations 4 and 5 use the account's own digest approval and pass the
declared generation to the SDK's rotation batch. Retain the reviewed current
executor modules and any kept noncanonical delegation manager. The Network
panel reads block height from the configured RPC or Home proxy and links only
to a configured explorer for the matching chain. Balance reads must use the
selected chain. Show the selected chain in the account identifier example.
Alliance addresses remain visible without an explorer. Account mappings remain unchanged.

Test generated manifests and both pinned tables, rejected selections and
addresses, and the SDK calls with synthetic inputs and offline transports.
