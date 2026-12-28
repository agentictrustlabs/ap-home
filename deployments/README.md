# Home contract records

Home uses the operator's public deployment for each chain. Updating npm ABIs does not change a chain's addresses. Keep the original chain ID and epoch when refreshing a record, unless the operator has deliberately changed the authority deployment.

For AP1 and AP3 the records in `deployments/json/` are the signed town descriptor's `chain.deployment` plus `chain.deploymentEpoch`. The issuer, custody policy, approvals and signed credential status stay specific to the estate. A credential standing registry is a public contract. Adding it grants no signing rights.

| Estate | Signed record | Chain |
| --- | --- | --- |
| AP1 | [fr-town-2](https://fr-town-2-town-agent.richardpedersen3.workers.dev/.well-known/ap-town.json) | 3432073 |
| AP3 | [hn-town](https://hn-town-town-agent.richardpedersen3.workers.dev/.well-known/ap-town.json) | 3436996 |

The Base Sepolia, Faithchain and Hopechain records preserve the network addresses and epochs previously supplied by the pinned 1.0.0-alpha.50 release. The contracts package stopped shipping network addresses at 1.0.0-alpha.51. A build from a verified descriptor uses the operator-supplied deployment. Keep a complete, independent record for each network.

Run `pnpm check:estate-shape ap1-estate` and `pnpm check:estate-shape ap3-estate` to verify the configured estate bindings. Use the AP Studio parity check against the signed town records before a release.
