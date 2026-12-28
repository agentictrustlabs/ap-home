import type { Address } from 'viem';
import type { Deployments as Generation4 } from './faithchain.js';
export interface Deployments extends Generation4 {
  /** The bridge a generation-4 account enters to become generation 5 (spec 447 §3.4). */
  readonly generation5Bridge: Address;
  /** The account core this estate ran before. Its factory still answers for every account it made. */
  readonly previousGeneration: Readonly<Record<'agentAccountFactory' | 'agentAccountImplementation' | 'delegationManager', Address>> & Readonly<Record<string, unknown>>;
}
export declare const CONTRACTS: Deployments;
export default CONTRACTS;
