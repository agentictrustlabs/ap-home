// Taken unchanged from @agenticprimitives/contracts 1.0.0-alpha.50, the last release that carried deployment records.
// Source: deployments-registries-base-sepolia.json
import type { Address } from 'viem';
export interface Deployments {
  readonly "agreementRegistry": Address;
  readonly "attestationRegistry": Address;
  readonly "deploymentEpoch": string;
}
export declare const CONTRACTS: Deployments;
export default CONTRACTS;
