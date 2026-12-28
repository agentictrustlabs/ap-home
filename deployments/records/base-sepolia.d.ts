// Taken unchanged from @agenticprimitives/contracts 1.0.0-alpha.50, the last release that carried deployment records.
// Source: deployments-base-sepolia.json
import type { Address } from 'viem';
export interface Deployments {
  readonly "agentAccountFactory": Address;
  readonly "agentAccountImplementation": Address;
  readonly "agentNameRegistry": Address;
  readonly "agentNameResolver": Address;
  readonly "agentNameUniversalResolver": Address;
  readonly "agentProfileResolver": Address;
  readonly "agentRelationship": Address;
  readonly "agreementRegistry": Address;
  readonly "allowedMethodsEnforcer": Address;
  readonly "allowedTargetsEnforcer": Address;
  readonly "approvedHashRegistry": Address;
  readonly "attestationRegistry": Address;
  readonly "callDataHashEnforcer": Address;
  readonly "custodyPolicy": Address;
  readonly "delegationManager": Address;
  readonly "deployer": Address;
  readonly "entryPoint": Address;
  readonly "geoFeatureRegistry": Address;
  readonly "mockUsdc": Address;
  readonly "ontologyTermRegistry": Address;
  readonly "paymentEnforcer": Address;
  readonly "paymentReceiptRegistry": Address;
  readonly "permissionlessSubregistry": Address;
  readonly "permissionlessSubregistryDemoAgent": Address;
  readonly "quorumEnforcer": Address;
  readonly "relationshipTypeRegistry": Address;
  readonly "shapeRegistry": Address;
  readonly "skillDefinitionRegistry": Address;
  readonly "smartAgentPaymaster": Address;
  readonly "timestampEnforcer": Address;
  readonly "universalSignatureValidator": Address;
  readonly "valueEnforcer": Address;
  readonly "agentRegistryBase": Address;
  readonly "agenticGovernance": Address;
  readonly "timelockController": Address;
  readonly "governanceGuardian": Address;
  readonly "chainId": number;
  readonly "_permissionlessSubregistryRetired": string;
  readonly "_retiredRoots": string;
  readonly "permissionlessSubregistries": string;
  readonly "deploymentEpoch": string;
}
export declare const CONTRACTS: Deployments;
export default CONTRACTS;
