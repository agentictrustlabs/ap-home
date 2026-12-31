// THE STANDING WIRE ON CHAIN, the chain half of the build's `issuance-standing` step (Ring 0 spec 465 §6.2.3).
//
// The issuer agent approves hash(S) by ONE call to itself, `approveDigest(hash(S))`; the account derives the registry
// key under the custody epoch it is in when the call lands. Like the issuer's facets (issuer-chain.mts), the operation
// is signed by the agent's custodian in the key vault and sponsored by the town's paymaster. No raw key is held.
//
// It reads first: an approved digest is never approved twice. After a send it reads again and requires the approval.
// The read is `ApprovedHashRegistry.isApproved(agent, approvedHashKey(hash, custodyEpoch))`: `readContract` only.
import { AgentAccountClient, approvedHashKey, approvedHashRegistryAbi, readCustodyEpoch } from '@agenticprimitives/agent-account';
import { createPublicClient, http, type Address, type Hex, type LocalAccount } from 'viem';
import { userOpSender } from './agent-userop.mts';
import { CHAIN_POLL_MS } from './chain-poll.mts';

export interface StandingChainInput {
  rpcUrl: string;
  chainId: number;
  /** The chain's deployment record (entryPoint, agentAccountFactory, smartAgentPaymaster). */
  deployment: Record<string, unknown>;
  /** The estate's `APPROVED_HASH_REGISTRY`. */
  registry: Address;
  /** The issuer agent. */
  agent: Address;
  standingHash: Hex;
  /** The self-call `buildIssuanceStanding` returned (`approve`). */
  approve: { to: Address; value: bigint; data: Hex };
  custodian?: LocalAccount;
  relayer?: LocalAccount;
  /** false: read and say. true: approve when it is not approved, then read again and require it. */
  run: boolean;
  log?: (line: string) => void;
}

const addr = (v: unknown, what: string): Address => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`the deployment record has no ${what}`);
  return v as Address;
};

export async function standingOnChain(input: StandingChainInput): Promise<{ approved: boolean; epoch: bigint; sent: boolean }> {
  const log = input.log ?? ((l: string) => console.log(l));
  const agent = input.agent.toLowerCase() as Address;
  if (input.approve.to.toLowerCase() !== agent || input.approve.value !== 0n) throw new Error('the approval is a zero-value call from the issuer agent to itself');
  const chain = { id: input.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(input.rpcUrl) });
  const read = async () => {
    const epoch = await readCustodyEpoch(pc as never, agent);
    const approved = await pc.readContract({ address: input.registry, abi: approvedHashRegistryAbi, functionName: 'isApproved', args: [agent, approvedHashKey(input.standingHash, epoch)] }) === true;
    return { approved, epoch };
  };
  let st = await read();
  log(`standing wire ${input.standingHash}: ${st.approved ? 'approved' : 'not approved'} by ${agent} at custody epoch ${st.epoch}`);
  if (st.approved || !input.run) return { ...st, sent: false };
  if (!input.custodian || !input.relayer) throw new Error('standingOnChain: a run needs the vault custodian and the vault relayer');
  const DEP = input.deployment;
  const send = userOpSender({
    client: new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: addr(DEP.entryPoint, 'entryPoint'), factory: addr(DEP.agentAccountFactory, 'agentAccountFactory') }),
    rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: addr(DEP.entryPoint, 'entryPoint'), paymaster: addr(DEP.smartAgentPaymaster, 'smartAgentPaymaster'),
    custodian: input.custodian, relayer: input.relayer, log,
  });
  await send(agent, { to: agent, value: 0n, data: input.approve.data }, `approve the standing wire ${input.standingHash}`);
  st = await read();
  if (!st.approved) throw new Error(`the issuer agent ${agent} sent approveDigest but the registry does not show ${input.standingHash} approved at epoch ${st.epoch}`);
  log(`standing wire ${input.standingHash}: approved`);
  return { ...st, sent: true };
}
