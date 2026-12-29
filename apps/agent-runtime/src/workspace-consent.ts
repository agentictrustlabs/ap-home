// Generate only the one read the organization needs for the member profile
// addressed to it. Neither the application nor the browser can supply a wire.
import { CONTRACTS as ap1 } from '@ap-home/deployments/fr-town-2';
import { CONTRACTS as ap3 } from '@ap-home/deployments/hn-town';
import { CONTRACTS as faithnet } from '@ap-home/deployments/faithchain-5';
import { workspaceMember, workspaceProof, type WorkspaceProof } from '@ap-home/shared/workspace-session';
import {
  buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, hashDelegation, ROOT_AUTHORITY,
} from '@agenticprimitives/delegation';
import { addr } from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';

function terms(proof: WorkspaceProof) {
  const { membership, client, owner, created } = workspaceProof.parse(proof);
  const deployment = [ap1, ap3, faithnet].find(d => d.chainId === client.chainId);
  if (!membership || !deployment || deployment.agentAccountFactory.toLowerCase() !== client.factory ||
      deployment.deploymentEpoch !== client.epoch) throw Error('private_membership_scope');
  const delegation = {
    delegator: owner, delegate: client.governor, authority: ROOT_AUTHORITY,
    salt: BigInt(membership.salt), signature: '0x' as Hex,
    caveats: [
      buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:member.profile:' + client.governor], ops: ['read'] }]),
      buildCaveat(addr.parse(deployment.timestampEnforcer.toLowerCase()), encodeTimestampTerms(created, membership.expires)),
      buildCaveat(addr.parse(deployment.valueEnforcer.toLowerCase()), encodeValueTerms(0n)),
    ],
  };
  return { delegation, manager: addr.parse(deployment.delegationManager.toLowerCase()) };
}

export function membershipDigest(proof: WorkspaceProof) {
  const { delegation, manager } = terms(proof);
  return hashDelegation(delegation, proof.chainId, manager);
}

export function membershipWire(proof: WorkspaceProof, signature: Hex) {
  const { delegation } = terms(proof);
  return workspaceMember.shape.membershipDelegation.parse({ ...delegation, salt: delegation.salt.toString(), signature });
}
