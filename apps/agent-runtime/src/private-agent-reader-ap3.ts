// AP3 generation 5. Release pins from the signed hn-town deployment and verified block 9114.
// Never derive these addresses or hashes from an incoming request.
import type { Hex } from 'viem';

type CodePin = { address: Hex; codeHash: Hex; implementation?: { address: Hex; codeHash: Hex } };
const proxyCodeHash = '0x56fc8c1852d9331150e763fd175847905de7e3efecaef8f1a7be45d66a8697f7';
const direct = (address: Hex, codeHash: Hex) => ({ address, codeHash });
const proxy = (address: Hex, implementation: Hex, hash: Hex): CodePin =>
  ({ address, codeHash: proxyCodeHash, implementation: direct(implementation, hash) });

export const ap3 = {
  chainId: 3436996,
  epoch: 'ep_dca0781823f96c45',
  genesisHash: '0xb902196925e7a2470b9cb06330e2fea128dec858e939b138d9894084c9b3fe19',
  gateway: 'https://hn-town-chain-gateway.richardpedersen3.workers.dev',
  proxyCodeHash,
  factory: proxy('0xd7af704366cb0abdeed85cf8a36fd9f79fccdd6c', '0xf3683145c21f05bf667a2184e9f24676ed4184f0',
    '0xad1358bd0faf9b020031f4e7bb3d4c4474e17a043b349816dd273e4bef679c7d'),
  bootstrap: direct('0xcc76a8976036da2be77763fe936e6034bb41a6f4',
    '0xf9026aa0ce738e078c5438cdc3af0e1c73dfb4dbd3e173ac25060ab7e9f3d61d'),
  custody: proxy('0x7d773b8800dc0ba8277d48852d58fe79fafba9f2', '0x1dcdca05cacf71fc7d3b1c1d657a1319337477b4',
    '0x064de89c9f707d6727c18fd158b50e6c7ce53a2890417d8c1def8e5297feb21c'),
  implementation: direct('0x9b15dbcf165c514fb49d4f8377927b9095489145',
    '0xffad168a6972c7a171879b895c7365bb07b80dff4ed474ee9170cae51d897183'),
  manager: proxy('0xab5c4bc3ce0d175a077a53439a305c65f2f58369', '0x11b3c8ae448a477bd33d23619f718e4b0eb5fae3',
    '0x50ca13701bfa600a6cc45694a0442eff763d4c750b5859e006c4aa6d1f6a3a32'),
  timestamp: proxy('0x0aec8202fbdda9c2336b9d1ae876849f40f69160', '0xeb0755f276eb93f354bea2d7b1b50f9c1beeee51',
    '0x4c33f75279894b04a908e86bd78913df2393f6fbc55fde4fd624fc71e393dba8'),
  allowedTargets: proxy('0x018cd3a6a1d129131441b062dfab14f39508b349', '0x0bc653c9a07f19f3678592d8bb222a25700930b8',
    '0x67bb7911d67d43852f6b07e4e0a0bcf153c682521faa84884199582ef817b186'),
  allowedMethods: proxy('0xeb9835d78b765f6d065beb8f8df68bfdf46f8c3d', '0x8db241fdec36434f100f366a769833f6ec9dba66',
    '0xcd2c928efc476f91a0c67edc05a54824ebe4174b1cc4601a1ae140df6987931b'),
} as const;
