// Faithnet, contracts generation 5 on faithchain. Pins from deployments/json/faithchain-5.json and block 226938.
// Never derive these addresses or hashes from an incoming request.
import type { Hex } from 'viem';
import type { CodePin } from './private-agent-reader-ap1.js';

const proxyCodeHash = '0x56fc8c1852d9331150e763fd175847905de7e3efecaef8f1a7be45d66a8697f7';
const direct = (address: Hex, codeHash: Hex) => ({ address, codeHash });
const proxy = (address: Hex, implementation: Hex, hash: Hex): CodePin =>
  ({ address, codeHash: proxyCodeHash, implementation: direct(implementation, hash) });

export const faithnet = {
  chainId: 34348,
  epoch: 'ep_63aeacc145f88b42',
  genesisHash: '0xd495f81c0e74f7c50756ac8c11e84515fd85a9265709c86f2a91e18c365112ab',
  gateway: 'https://rpc.faithnet.io',
  proxyCodeHash,
  factory: proxy('0x8fe0d95a9cc678e8e9a89a1164a061594af49bef', '0x30877b2a3e391a08e3d51967998cf0767214ce37',
    '0x0fa7451382245496a1f98ccf6ba64b5ce8cea39d4d5dac08524d6dab252c43f9'),
  bootstrap: direct('0x02570cd329466103b86477c1c854ef1e5969157d',
    '0xd1d9e877b9668af4aaf321df6bdc5643452717d4e76a4137f19e06c1c0e7d3e4'),
  custody: proxy('0x022410c20df243843812124c695fbb7c9e450edb', '0x9f9affa440fe4fe6adf5e861175d973de998377a',
    '0x4f445ca987e514f67411f7bceda9ed78e8e5f3c37ec2e10ee7150076316a1475'),
  implementation: direct('0xcedf5b358d5c73c34ee41a56203ff9ff78339eb1',
    '0x9259da989ceec79a5610ebe06625a11b0e7e474df55c3fe8e29dcc1ba0cd37d4'),
  // Generation 4's account code (previousGeneration.agentAccountImplementation in the same record). An account made
  // before 2026-12-28 runs it until its owner's next signature moves the account (spec 447).
  previousImplementation: direct('0x9773d1703125956c49bf125633017bd5b4178bae',
    '0x1989b70306648564eff2e600a0a2b2d66b760ec61d5e17ec008491030c7dd9e2'),
  manager: proxy('0xce989bac7a99f33d4101768f2b09aea2a1358345', '0x26301bf2c11ae883e7a2601269ac564e546a84ae',
    '0x9f799693527e53b261321156df319bd51d65a888616c5aad9d141af635047073'),
  timestamp: proxy('0x76df0b72503277a1e3569d99dd0087dca54729bd', '0x23d2e0f70861417163f723c4f5e14a2de9f42886',
    '0xe79e9a2e1074d3164ba50ec993f5e01dcac2b5b9ddfd38b42710fd6c75779947'),
  allowedTargets: proxy('0xc06d148e6e993c229f6ae9e979d07a988df26fa4', '0x59aefe77a34b35789bfd86fbe8e14c739e83af93',
    '0x54189bb78debbe67e05a50db5fbf88ab6e3f2e14b628e00cc1c1b1a2d5dee01d'),
  allowedMethods: proxy('0xd37fb3e8c74e2d3bed57fef089cf5da676c5d596', '0x965f1bb3b54e3570ea88877b070c4477b78b15ea',
    '0xe846a74582e85f61f641646fab113a3a63c98d8eca6594d255d89e5f83a554e6'),
} as const;
