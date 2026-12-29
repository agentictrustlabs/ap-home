// Taken unchanged from @agenticprimitives/contracts 1.0.0-alpha.50, the last release that carried deployment records.
import type { Address } from 'viem';
import type { Deployments } from './base-sepolia.js';
export type { Deployments };
export declare const BASE_SEPOLIA: Deployments;
export declare const FAITHCHAIN: Deployments;
export declare const FAITHCHAIN_5: Deployments;
export declare const HOPECHAIN: Deployments;
export declare const PAYMASTER_ANVIL: Deployments;
export declare const REGISTRIES_BASE_SEPOLIA: Deployments;
export declare const REGISTRIES_HOPECHAIN: Deployments;

export declare const FRONT_RANGE: typeof import('./fr-town-2.js').CONTRACTS;
export declare const HN_TOWN: typeof import('./hn-town.js').CONTRACTS;
export type Network = 'fr-town-2' | 'hn-town' | 'base-sepolia' | 'faithchain' | 'faithchain-5' | 'hopechain' | 'paymaster-anvil' | 'registries-base-sepolia' | 'registries-hopechain';
export declare function getDeployments(network: Network): Deployments;
