// Taken unchanged from @agenticprimitives/contracts 1.0.0-alpha.50, the last release that carried deployment records.
// Source: deployments-paymaster-anvil.json
import type { Address } from 'viem';
export interface Deployments {
  readonly "smartAgentPaymaster": Address;
  readonly "deposit": number;
  readonly "stake": number;
  readonly "deploymentEpoch": string;
}
export declare const CONTRACTS: Deployments;
export default CONTRACTS;
