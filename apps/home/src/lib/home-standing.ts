// IS THIS ACCOUNT ONE THIS ESTATE CAN STILL OPERATE?
//
// An AgentAccount is bound, in its implementation, to the EntryPoint it was deployed under. When an estate moves to a
// fresh contract generation the chain keeps every earlier account, but the estate's runtime sends operations through the
// NEW EntryPoint only, and an earlier account refuses those (`NotFromEntryPoint`). Such an account can be read and can
// never act here again. Sign-in records made before the move (an email or phone facet in KV) still name it, so the
// question has to be asked of the chain, not of the record.
import type { Address } from 'viem';

export type HomeStanding = 'current' | 'retired' | 'undeployed';

const ENTRY_POINT_ABI = [
  { type: 'function', name: 'entryPoint', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
] as const;

/** The two reads this needs; viem's PublicClient satisfies it. */
export interface StandingReader {
  getCode(args: { address: Address }): Promise<string | undefined>;
  readContract(args: { address: Address; abi: typeof ENTRY_POINT_ABI; functionName: 'entryPoint' }): Promise<unknown>;
}

/** `undeployed` when the address has no code (a counterfactual account is deployed under the current generation when it
 *  is first used), `retired` when its code answers a different EntryPoint than the estate's, `current` otherwise. An
 *  EIP-7702 designator is `current`: its attached code is not an AgentAccount proxy and is not judged here. A chain
 *  that cannot be read THROWS: the caller refuses, it never guesses. */
export async function homeStanding(reader: StandingReader, account: Address, estateEntryPoint: Address): Promise<HomeStanding> {
  const code = (await reader.getCode({ address: account })) ?? '0x';
  if (code === '0x') return 'undeployed';
  if (code.toLowerCase().startsWith('0xef0100')) return 'current';
  const bound = await reader.readContract({ address: account, abi: ENTRY_POINT_ABI, functionName: 'entryPoint' });
  return typeof bound === 'string' && bound.toLowerCase() === estateEntryPoint.toLowerCase() ? 'current' : 'retired';
}

/** The 0x address inside a canonical agent id (CAIP-10) or a bare address; null when there is none. */
export function addressOfAgent(agent: string): Address | null {
  return (agent.match(/0x[0-9a-fA-F]{40}$/)?.[0] as Address | undefined) ?? null;
}

export const RETIRED_ACCOUNT_NOTICE =
  'This account was created before this estate’s contracts were replaced, so it can no longer approve anything here. '
  + 'Sign out and sign in again to open your current Home. If the same account opens, create a new Home.';
