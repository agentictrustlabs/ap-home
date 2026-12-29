// THE OPERATOR'S OWN CHAIN READER, for the approver and the authority Workers (Ring 0 spec 465 §6.2.3: "the custody
// fact is checked twice, by the approver and by the authority, each through the operator's own chain reader and not
// through the estate runtime").
//
// Each Worker has its own `RPC_URL` secret and binds the town's finality service. A read here is at the service's
// VERIFIED head, which this Worker's own node must hold at that height, and is pinned to that block's hash
// (apps/vault/src/verified-chain.ts `pinnedChainPort`, reused unchanged). There is no `latest` tag, no log scan and
// no second reader: no verified head is a failed read, and a failed read is a refusal.
import type { Abi, Address, Hex } from 'viem';
import { jsonRpcBatch, readsAt, type BatchRpc } from '@ap-home/shared/issuer-key-reading';
import { finalitySource, jsonRpc, pinnedChainPort, type FinalBlock, type Finality, type PinnedChainPort } from '../../../vault/src/verified-chain.js';
import { namehash } from '@agenticprimitives/agent-naming';
import { ESTATE_NAME_REGISTRIES } from '@ap-home/shared/estate-credential-types';
import type { EstateEvidencePorts, MembershipCustody } from '../estate-credential-types.js';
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

export interface ContractCall { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] }

const CUSTODY_ABI = [
  { type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'hasPasskey', stateMutability: 'view', inputs: [{ name: 'credentialIdDigest', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;

/** The member rule's one contract read. */
export const custodyCall = (member: string, custody: MembershipCustody): ContractCall => custody.kind === 'eoa'
  ? { address: member as Address, abi: CUSTODY_ABI, functionName: 'isCustodian', args: [custody.address] }
  : { address: member as Address, abi: CUSTODY_ABI, functionName: 'hasPasskey', args: [custody.digest] };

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
      const held = await client.readContract(custodyCall(member, custody));
      return held === true && await client.stillCanonical();
    } catch {
      return false;
    }
  };
}

const NAME_ABI = [
  { type: 'function', name: 'owner', stateMutability: 'view', inputs: [{ name: 'node', type: 'bytes32' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'isExpired', stateMutability: 'view', inputs: [{ name: 'node', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;
type NameOwner = NonNullable<EstateEvidencePorts['ownsName']>;
/** THE NAME RULE'S TWO READS (`name-owner-now-v1`), over whichever pinned reader the layer has. The registry is the one
 *  this estate and chain have a row for (shared `ESTATE_NAME_REGISTRIES`), never one an order names. */
export async function nameOwnedNow(read: (call: ContractCall) => Promise<unknown>, order: Parameters<NameOwner>[0], name: string): Promise<boolean> {
  const at = ESTATE_NAME_REGISTRIES.find((r) => r.estate === order.estate && r.chainId === order.chainId);
  if (!at || !name.endsWith('.' + at.root)) return false;
  const args = [namehash(name)];
  const [owner, expired] = await Promise.all((['owner', 'isExpired'] as const).map((functionName) => read({ address: at.registry, abi: NAME_ABI, functionName, args })));
  return typeof owner === 'string' && owner.toLowerCase() === order.member.toLowerCase() && expired === false;
}
/** The name rule at a verified head this Worker takes itself. Any failure is "no". */
export const nameAtVerifiedHead = (port: () => PinnedChainPort): NameOwner => async (order, name) => {
  try {
    const client = await verifiedBlockClient(port());
    return await nameOwnedNow((call) => client.readContract(call as Parameters<typeof client.readContract>[0]), order, name) && await client.stillCanonical();
  } catch { return false; }
};

/** The batch form of this Worker's own reader: the same node as `operatorChain`, several reads in one request. */
export function operatorBatch(env: OperatorChainEnv): BatchRpc {
  const rpc = env.RPC_URL?.trim();
  if (!rpc) throw Error('operator_chain_not_configured');
  return jsonRpcBatch(rpc);
}

/**
 * THE CHAIN AS ONE JUDGEMENT SEES IT (Ring 0 spec 466 L5): one verified head, every read of the judgement pinned to
 * that block's hash, and one exit comparison after the last read.
 *
 *   begin()     take the head now, so it is under way while the judgement waits for something else. The chain id is
 *               asked beside it: a reader for another chain fails the head, and with it every read.
 *   ahead()     send reads the judgement is about to ask for in one request. They are the same reads at the same
 *               block; a check that asks for one gets that answer, and a check that asks for another makes its own.
 *   settled()   the exit comparison: this reader still holds the block at that height. It is asked after the last
 *               read has answered and before anything is spent or signed. From then on the judgement reads nothing.
 *
 * Make one per judgement and drop it. It is never shared between judgements, requests or Workers: the judgement after
 * a signature must see what changed while the key was signing.
 */
export function chainJudgement(chain: () => { port: PinnedChainPort; batch: BatchRpc }) {
  let taken: Promise<{ port: PinnedChainPort; batch: BatchRpc; chainId: number; block: FinalBlock; at: ReturnType<typeof readsAt> }> | undefined;
  let exit: Promise<boolean> | undefined;
  const open = () => {
    if (exit) throw Error('judgement_settled');
    if (!taken) {
      taken = (async () => {
        const { port, batch: send } = chain();
        const batch: BatchRpc = async (calls) => { if (exit) throw Error('judgement_settled'); return send(calls); };
        const [chainId, block] = await Promise.all([port.getChainId(), port.getBlock({ blockTag: 'latest' })]);
        return { port, batch, chainId, block, at: readsAt(block, batch) };
      })();
      // A failed head is met by whoever reads at it.
      taken.catch(() => undefined);
    }
    return taken;
  };
  return {
    begin(): void { void open(); },
    /** The head and the batch it is read through, for a reading that is made of its own parts (`issuerKeyReading`). */
    async reader(): Promise<{ block: FinalBlock; batch: BatchRpc }> { const { block, batch } = await open(); return { block, batch }; },
    async client(): Promise<BlockClient> {
      const { chainId, block, at } = await open();
      return { chainId, block: { number: block.number, hash: block.hash as Hex, timestamp: block.timestamp },
        getCode: ({ address }) => at.client.getCode({ address }),
        readContract: (args) => at.client.readContract(args as ContractCall) };
    },
    ahead(reads: { codes?: readonly Address[]; calls?: readonly ContractCall[] }): void {
      if (taken && !exit) void taken.then(({ at }) => { if (!exit) at.prefetch(reads); }).catch(() => undefined);
    },
    /** The member rule's read (`custody-now-v1`) at this judgement's head. Any failure is "no". Its exit comparison is
     *  the judgement's own: `true` here counts only when `settled()` is true. */
    async custodies(member: string, custody: MembershipCustody): Promise<boolean> {
      try { return await (await open()).at.client.readContract(custodyCall(member, custody)) === true; } catch { return false; }
    },
    /** The name rule's reads (`name-owner-now-v1`) at this judgement's head, on the same terms as `custodies`. */
    async ownsName(order: Parameters<NameOwner>[0], name: string): Promise<boolean> {
      try { const { at } = await open(); return await nameOwnedNow((call) => at.client.readContract(call), order, name); } catch { return false; }
    },
    /** False when the head was not had, or is no longer this reader's block at that height. True without a question
     *  only when the judgement read nothing from the chain. */
    settled(): Promise<boolean> {
      const head = taken;
      return exit ??= (async () => {
        if (!head) return true;
        try { const { port, block } = await head; return (await port.getBlock({ blockNumber: block.number })).hash === block.hash; }
        catch { return false; }
      })();
    },
  };
}
export type ChainJudgement = ReturnType<typeof chainJudgement>;
