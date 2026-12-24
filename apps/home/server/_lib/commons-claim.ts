// A free label and an unused per-owner claim are independent facts. The
// Commons registrar remembers the first purchase even without a reverse name.
import { createPublicClient, http, namehash, parseAbi, zeroAddress, zeroHash, type Address } from 'viem';
import { commonsGateway } from './commons-price';

const abi = parseAbi([
  'function PARENT_NODE() view returns (bytes32)',
  'function REGISTRY() view returns (address)',
  'function claimedBy(address owner) view returns (bytes32)',
  'function owner(bytes32 node) view returns (address)',
  'function label(bytes32 node) view returns (string)',
]);

export interface ClaimLookup {
  owner: Address;
  subregistry: Address;
  tld: string;
  chainId: number;
  commonsChainId: number;
  localRpc?: string;
}
export type CommonsClaim = { state: 'unused' } | { state: 'claimed'; name?: string };

export async function commonsClaim(o: ClaimLookup): Promise<CommonsClaim> {
  const url = o.chainId === o.commonsChainId && o.localRpc ? o.localRpc : await commonsGateway();
  const client = createPublicClient({ transport: http(url, {
    retryCount: 1, timeout: 6000, fetchOptions: { cache: 'no-store', redirect: 'manual' },
  }) });
  // The gateway caches latest reads. Never reuse an earlier "unused" result.
  const registrar = { address: o.subregistry, abi, blockTag: 'pending' } as const;
  const [chain, parent, node] = await Promise.all([
    client.getChainId(),
    client.readContract({ ...registrar, functionName: 'PARENT_NODE' }),
    client.readContract({ ...registrar, functionName: 'claimedBy', args: [o.owner] }),
  ]);
  if (chain !== o.commonsChainId || parent !== namehash(o.tld)) throw Error('Wrong Commons registrar');
  if (node === zeroHash) return { state: 'unused' };
  // claimedBy is permanent. Only describe the name as theirs if the registry
  // confirms its label AND current owner. A resolver target is insufficient.
  try {
    const registry = await client.readContract({ ...registrar, functionName: 'REGISTRY' });
    if (registry === zeroAddress) return { state: 'claimed' };
    const record = { address: registry, abi, blockTag: 'pending', args: [node] } as const;
    const [label, owner] = await Promise.all([
      client.readContract({ ...record, functionName: 'label' }),
      client.readContract({ ...record, functionName: 'owner' }),
    ]);
    const name = label + '.' + o.tld;
    if (owner.toLowerCase() === o.owner.toLowerCase() && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(label)
      && namehash(name) === node) return { state: 'claimed', name };
  } catch { /* a missing display label cannot reinstate eligibility */ }
  return { state: 'claimed' };
}

export async function claimRefusal(o: ClaimLookup, read = commonsClaim) {
  const claim = await read(o).catch(() => null);
  if (claim?.state === 'unused') return null;
  if (claim?.state === 'claimed') return {
    status: 409, error: 'already_claimed', detail: (claim.name
      ? 'This agent already owns ' + claim.name + '. '
      : 'This agent has already claimed a .' + o.tld + ' name. ') +
      'AP Commons allows one .' + o.tld + ' name per agent. No new payment was authorized.',
  };
  return { status: 503, error: 'claim_unavailable', detail: 'Home could not check this agent’s previous claims. No payment was authorized. Try again shortly.' };
}
