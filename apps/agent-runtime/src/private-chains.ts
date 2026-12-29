// The chains of the estates the builder made, for private accounts: each contract a reader relies on, with the hash of
// its code. scripts/lib/private-chain-pins.mts reads them once, at build time, from the town's checked deployment record
// and its chain. They are compiled in; no request can supply or change one. AP1, AP3 and Faithnet keep their own files.
import { z } from 'zod';
import type { Hex } from 'viem';
import { addr } from '@ap-home/shared/private-agent';
import type { CodePin } from './private-agent-reader-ap1.js';
import built from './private-chains.json' with { type: 'json' };

/** Every contract behind a proxy on a generation 5 chain has this exact proxy code. */
export const PROXY_CODE_HASH = '0x56fc8c1852d9331150e763fd175847905de7e3efecaef8f1a7be45d66a8697f7' as const;
const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
const direct = z.strictObject({ address: addr, codeHash: hash });
const proxy = z.strictObject({ address: addr, codeHash: z.literal(PROXY_CODE_HASH), implementation: direct });

export const chainPinsShape = z.strictObject({
  chainId: z.int().positive(), epoch: z.string().regex(/^ep_[0-9a-f]{16}$/), genesisHash: hash,
  gateway: z.url({ protocol: /^https$/ }).refine(s => new URL(s).origin === s), proxyCodeHash: z.literal(PROXY_CODE_HASH),
  factory: proxy, bootstrap: direct, custody: proxy, implementation: direct, manager: proxy,
  timestamp: proxy, allowedTargets: proxy, allowedMethods: proxy,
});
export interface ChainPins {
  readonly chainId: number; readonly epoch: string; readonly genesisHash: Hex; readonly gateway: string; readonly proxyCodeHash: Hex;
  readonly factory: CodePin; readonly bootstrap: CodePin; readonly custody: CodePin; readonly implementation: CodePin; readonly manager: CodePin;
  readonly timestamp: CodePin; readonly allowedTargets: CodePin; readonly allowedMethods: CodePin;
}
export const BUILT_CHAINS: readonly ChainPins[] = Object.freeze(chainPinsShape.array().parse(built));
