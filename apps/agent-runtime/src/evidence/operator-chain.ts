// THE OPERATOR'S OWN CHAIN READER, for the approver and the authority Workers (Ring 0 spec 465 §6.2.3: "the custody
// fact is checked twice, by the approver and by the authority, each through the operator's own chain reader and not
// through the estate runtime").
//
// Each Worker has its own `RPC_URL` secret and binds the town's finality service. A read here is at the service's
// VERIFIED head, which this Worker's own node must hold at that height, and is pinned to that block's hash
// (apps/vault/src/verified-chain.ts `pinnedChainPort`, reused unchanged). There is no `latest` tag, no log scan and
// no second reader: no verified head is a failed read, and a failed read is a refusal.
import type { Address, Hex } from 'viem';
import { finalitySource, jsonRpc, pinnedChainPort, type Finality, type PinnedChainPort } from '../../../vault/src/verified-chain.js';
import type { MembershipCustody } from '../estate-credential-types.js';
import type { BlockClient } from './chain.js';

export interface OperatorChainEnv {
  /** Secret. This Worker's own reader of the estate's chain. Never the estate runtime's. */
  RPC_URL?: string;
  /** The town chain's finality service: a service binding (`verifiedHead()`), or its HTTPS form. Exactly one. */
  TOWN_FINALITY?: Finality;
  TOWN_FINALITY_URL?: string;
  /** The chain deployment the finality service must name. Optional: absent, any epoch it names is taken. */
  TOWN_EPOCH?: string;
}

/** The pinned port from a Worker's settings. Throws `operator_chain_not_configured`. */
export function operatorChain(env: OperatorChainEnv, chainId: number): PinnedChainPort {
  const rpc = env.RPC_URL?.trim();
  if (!rpc) throw Error('operator_chain_not_configured');
  return pinnedChainPort({
    chainId, rpc: jsonRpc(rpc), finality: finalitySource({ binding: env.TOWN_FINALITY, url: env.TOWN_FINALITY_URL }),
    ...(env.TOWN_EPOCH?.trim() ? { epoch: env.TOWN_EPOCH.trim() } : {}),
  });
}

/**
 * ONE verified head and the reads pinned to it. Taken once per judgement: every read a check makes is of the same
 * block, whatever block number the caller's library asks for. `stillCanonical()` is the exit comparison.
 */
export async function verifiedBlockClient(port: PinnedChainPort): Promise<BlockClient & { stillCanonical(): Promise<boolean> }> {
  const [chainId, block] = await Promise.all([port.getChainId(), port.getBlock({ blockTag: 'latest' })]);
  return {
    chainId, block: { number: block.number, hash: block.hash as Hex, timestamp: block.timestamp },
    getCode: ({ address }) => port.getCode({ address, blockNumber: block.number }),
    readContract: (args) => port.readContract({ ...(args as Parameters<PinnedChainPort['readContract']>[0]), blockNumber: block.number }),
    stillCanonical: async () => (await port.getBlock({ blockNumber: block.number })).hash === block.hash,
  };
}

const CUSTODY_ABI = [
  { type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'hasPasskey', stateMutability: 'view', inputs: [{ name: 'credentialIdDigest', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;

/**
 * THE MEMBER RULE'S READ (`custody-now-v1`): does this credential custody the member's agent on the estate's chain
 * now? The same two account reads the Home's payment gate asks (`credentialCustodies`, stands-for.ts) and the issuer
 * host asks (apps/vault `memberCustodyRule`), made here by this Worker at a verified head it takes itself. Any
 * failure, and a head that stopped being canonical while it was read, is "no".
 */
export function custodyAtVerifiedHead(port: () => PinnedChainPort) {
  return async (member: string, custody: MembershipCustody): Promise<boolean> => {
    try {
      const client = await verifiedBlockClient(port());
      const held = await client.readContract(custody.kind === 'eoa'
        ? { address: member as Address, abi: CUSTODY_ABI, functionName: 'isCustodian', args: [custody.address] }
        : { address: member as Address, abi: CUSTODY_ABI, functionName: 'hasPasskey', args: [custody.digest] });
      return held === true && await client.stillCanonical();
    } catch {
      return false;
    }
  };
}
