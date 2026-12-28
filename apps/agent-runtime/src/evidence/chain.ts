import { createPublicClient, hashMessage, http, type Address, type Hex } from 'viem';
import { actReadsOf, observedDelegationChecks } from '@ap-home/shared/authority-observations';
import { hashDelegation, type Delegation, type MethodAuthorizationChecks } from '@agenticprimitives/delegation';
import { deriveObservation } from '@agenticprimitives/chain-state';
import type { AuthorityConfig } from './authority.js';

/** One block and the reads pinned to it. A Node authority builds it from its RPC (`rpcBlockClient`); a Worker
 *  from the operator's reader at the finality service's verified head (operator-chain.ts `verifiedBlockClient`). */
export interface BlockClient {
  chainId: number;
  block: { number: bigint; hash: Hex; timestamp: bigint };
  getCode(args: { address: Address; blockNumber?: bigint }): Promise<Hex | undefined>;
  readContract(args: unknown): Promise<unknown>;
}

export async function rpcBlockClient(rpc: string): Promise<BlockClient> {
  const client = createPublicClient({ cacheTime: 0, transport: http(rpc, { retryCount: 0, fetchOptions: { redirect: 'manual' } }) });
  const [chainId, block] = await Promise.all([client.getChainId(), client.getBlock({ blockTag: 'latest' })]);
  if (!block.hash || !block.number) throw Error('stale_chain');
  return { chainId, block: { number: block.number, hash: block.hash, timestamp: block.timestamp },
    getCode: args => client.getCode(args), readContract: args => client.readContract(args as never) };
}

/** Fresh, block-pinned chain observations for each release attempt. The
 * reader pass signs both wires with signMessage, i.e. EIP-191 over ref.
 * Issuance grants use the native EIP-712 hash. Never try another mode. */
export function liveChecksOver(config: Pick<AuthorityConfig, 'chainId' | 'tenantId' | 'enforcers'>, validator: Address, role: 'holder' | 'issuer', client: BlockClient): MethodAuthorizationChecks {
  const { chainId, enforcers: { delegationManager } } = config;
  const { block } = client;
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (client.chainId !== chainId || !block.hash || !block.number || block.timestamp > now + 5n || block.timestamp < now - 60n)
    throw Error('stale_chain');
  const reads = actReadsOf({
    CHAIN_ID: String(chainId), DELEGATION_MANAGER: delegationManager,
    UNIVERSAL_SIGNATURE_VALIDATOR: validator, ESTATE_ID: config.tenantId,
  }, { client: {
    getBlock: async () => block,
    getCode: args => client.getCode(args),
    readContract: args => client.readContract(args),
  } });
  const checks = observedDelegationChecks<Delegation>(reads, d => hashDelegation(d, chainId, delegationManager));
  if (role === 'issuer') return checks;
  return {
    ...checks,
    async verifySignature(input) {
      const wrapped = hashMessage({ raw: input.digest });
      const result = await checks.verifySignature({ ...input, digest: wrapped });
      if (result.observation.digest !== wrapped) throw Error('observation_mismatch');
      return { answer: result.answer, observation: { ...deriveObservation(result.observation), digest: input.digest } };
    },
  };
}

export async function liveChecks(config: AuthorityConfig, rpc: string, validator: Address, role: 'holder' | 'issuer'): Promise<MethodAuthorizationChecks> {
  return liveChecksOver(config, validator, role, await rpcBlockClient(rpc));
}
