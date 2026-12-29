// Spec 470 T25. AP1 generation 5, 2026-12-28. The estate build contract
// record and the runtime's issuer sender fix the addresses and epoch. The
// account email agreement fixes genesis, proxy code and account implementation.
// Runtime hashes and ERC-1967 slots checked against the verified town head.
// Updating any pin requires a release. Never learn pins from an RPC at runtime.
import type { Hex } from 'viem';

export type CodePin = { address: Hex; codeHash: Hex; implementation?: { address: Hex; codeHash: Hex } };
const proxyCodeHash = '0x56fc8c1852d9331150e763fd175847905de7e3efecaef8f1a7be45d66a8697f7';
const direct = (address: Hex, codeHash: Hex) => ({ address, codeHash });
const proxy = (address: Hex, implementation: Hex, hash: Hex): CodePin =>
  ({ address, codeHash: proxyCodeHash, implementation: direct(implementation, hash) });

export const ap1 = {
  chainId: 3432073,
  epoch: 'ep_c7b8e40c8ce63342',
  genesisHash: '0xa0f4e1df34e7f3715a576d73e60f77b77d0b45b888aef8fbf52e0fe561f8901a',
  gateway: 'https://fr-town-2-chain-gateway.richardpedersen3.workers.dev',
  proxyCodeHash,
  factory: proxy('0xa1c24df0191ccf96d11a571cd6c5fa50a729bdd4', '0xf436826b044cfa65f87dd825f25326803361689b',
    '0x274ccfed4ab661a5047daa8ba6bf1780f62009200b93c243b9aa7fee74aae4d0'),
  bootstrap: direct('0xe712605a98f97a046936f3e9c388b2d271f3a624',
    '0x683bb3b8184f077ed49b40180820aef2ef5127035229c491a82e40e9a70d01fb'),
  custody: proxy('0x9fe7b8ea01a3f344586d6b8b60b4c33c20b336a4', '0xd908dd6e545505ec27cdcf77f739a42efeb43128',
    '0x83619455fb6d17a8f0996a5d54253a84f15e6c6f0355d2749569582ac3eb5b23'),
  implementation: direct('0x558e29b23959b507afd18797c1d43f50de7b06ea',
    '0x33323b9151fb83456c3236eba30dd928550d4f311df9b4410e624778ad00609a'),
  manager: proxy('0x54fbeab1e2b88805aaefdef769082da2fb66d144', '0xe4b651d7b91f0da218209127586ee2984a55459b',
    '0x14f13cc8f09ab5d246e355d1e25a21370ea72ed84e48b5283eaf58d7a9d28df8'),
  timestamp: proxy('0xcd361a250d4cfcd0978fcd280b2bc9aac2b38bdb', '0x0bba8db160af5e9560ce4c9fa8ffebab898cf95f',
    '0x7734a7daf2308e614a092f81bc3899798915419fd0e63ec94ae6fc43d2b537e0'),
  allowedTargets: proxy('0x4b1d03b365c57ba50da99cb33e7059e08ba81aa6', '0xd9f8ead94405a8184536f3546cd44f62413da3b3',
    '0xdbf1176551f30ff66cb5a20e811d0bd43cae87f0bc18645cb2fac4afe43ca692'),
  allowedMethods: proxy('0x94ef6f96f293c728627e2adc3369757bcfafdabf', '0x530cad3a717ef8711632dcfc8c64662e2a729b27',
    '0xe306632067ebd942d7d567dc9db0036abc6b75aa1eb70fb4c986065d3fe9e679'),
} as const;
