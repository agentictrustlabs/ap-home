# Faithnet demo-account assessment, December 4, 2026

Faithnet Estate demonstrated 9 of 17 requirements at this checkpoint. The updated runner attached evidence to five additional rows. The vault retention gate failed, which left M14 and M15 open. Faithnet Town passed all 14 checks on its released card under the Town's own identity. The registry's statement remains `claimable: false`. [Estate statement](statement.json) · [Signed Estate reports](estate.json) · [Signed Town report](town.json)

| Requirements | Observation |
| --- | --- |
| M6, M8, M9 | Dave's unsigned confirmation left a private Library grant parked. His plan-bound mandate and separate document signature issued one grant to the test recipient. Replaying the final turn returned 404 and the private ledger still held one matching grant. [Approval and retry](3547287e4d3c972a6586510bcce62c0d6d1fa08bcd28d73108dbba5f54502d8b.txt) |
| M7 | Native requests enforced the addressee's authority. Two Home MCP OAuth connections each reached their own subject. Revoking the first connection invalidated its protected read and the second remained usable. [Resource checks](adc4282b1f6f0ee500359cde687a4c8037235ee09b512f325054da3906362450.txt) |
| M12 | Alice revoked her disposable grant in Faithchain block 187647. Her next read with that grant returned 401 while it was still within its validity period. [On-chain receipt and protected read](c2dddda85db275f0e8cb84e174dda1fba2b43f1ca79b7deb6ca92742ddb557ac.txt) |
| M14, M15 | Vault retention reached the deletion stage and encountered Cloudflare D1's ten-second resource limit. Both rows share the storage gate. The Faithnet vault repair increases the retry delay beyond that window and reduces the batch size. [Storage gate](c1e7e5a4c797fc55d948aa11762f35ca4246050b2e703890adcd7f20da611dcf.txt) · [Repair source](https://github.com/agentictrustlabs/ap-home/commit/e9b6a5f71668ddf6316511ae0e1d45dcf3955aa9) |

The signed envelopes and their original outputs were read back byte for byte from `faithnet-runtime-audit-archive/aims-evidence/sha256/a1e218992d7c85f230917dcbac7e73745be7b7b74f4baa4a9a072764b459d305.json`. The authorization ceremony used a synthetic Estate Library document. The workspace pilot still needs evidence from a member and steward. [Prior assessment and pilot evidence](../faithnet-authority-2026-12-04/README.md)
