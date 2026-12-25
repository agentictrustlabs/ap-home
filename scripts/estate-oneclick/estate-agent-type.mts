import { AGENT_TYPE_ID, buildDeclareAgentTypeCalls } from '@agenticprimitives/agent-naming';
import { zeroHash, type Address, type Hex } from 'viem';

// A place name has no derived type. Its dedicated service declares its own
// type before the town considers it for a scoped grant (459 I1, 461 I7).
export function estateTypeCalls(profileResolver: Address, agent: Address, current: Hex) {
  if (current === AGENT_TYPE_ID.service || current === AGENT_TYPE_ID.org) return [];
  if (current !== zeroHash) throw Error('Resolve the existing estate agent type before requesting accreditation.');
  return buildDeclareAgentTypeCalls({profileResolver,agent,agentType:'service',registered:true});
}
