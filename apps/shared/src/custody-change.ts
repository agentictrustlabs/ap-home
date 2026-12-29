// Spec 470. A read-only precondition for a mutation to an existing account.
// No credential proof, simulation, enrollment record or earlier read can satisfy it.
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { jsonRpc } from './verified-chain.js';

const address = /^0x(?!0{40}$)[0-9a-f]{40}$/i;
const blockHash = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const quantity = /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/;
const abi = parseAbi(['function entryPoint() view returns (address)', 'function isCustodian(address) view returns (bool)',
  'function hasPasskey(bytes32) view returns (bool)']);
const entryPointData = encodeFunctionData({ abi, functionName: 'entryPoint' });
const unavailable = { status: 503, error: 'custody_state_unavailable' } as const;
const needed = { status: 409, error: 'deployed_account_required' } as const;
const denied = { status: 403, error: 'current_custodian_required' } as const;
type Refusal = typeof unavailable | typeof needed | typeof denied;
type Read = { chainId: number; entryPoint?: string; rpcUrl?: string; account: string; custodian?: string; passkeyDigest?: string };

/** Require the same chain, block hash and estate EntryPoint for the code and
 * account reads. A successful result grants nothing. Keep the method's own
 * session, proof, mandate, trustee or on-chain authorization checks in place. */
export async function custodyMutationRefusal(input: Read): Promise<Refusal | null> {
  const { chainId, entryPoint, rpcUrl, account, custodian, passkeyDigest } = input;
  if (!Number.isSafeInteger(chainId) || chainId < 1 || !entryPoint || !address.test(entryPoint) || !rpcUrl)
    return unavailable;
  if (typeof account !== 'string' || !address.test(account) ||
      (passkeyDigest !== undefined && (custodian !== undefined || typeof passkeyDigest !== 'string' ||
        !/^0x(?!0{64}$)[0-9a-f]{64}$/i.test(passkeyDigest))) ||
      (custodian !== undefined && (typeof custodian !== 'string' || !address.test(custodian)))) return denied;
  try {
    const rpc = jsonRpc(rpcUrl);
    const [chain, head] = await Promise.all([
      rpc('eth_chainId', []), rpc('eth_getBlockByNumber', ['latest', false]),
    ]);
    if (chain !== '0x' + chainId.toString(16) || !head || typeof head !== 'object') return unavailable;
    const { hash, number, timestamp } = head as Record<string, unknown>;
    if (typeof hash !== 'string' || !blockHash.test(hash) || typeof number !== 'string' || !quantity.test(number) ||
        number === '0x0' || typeof timestamp !== 'string' || !quantity.test(timestamp)) return unavailable;
    const time = Number(timestamp);
    // Same head age and clock allowance as the estate account profile.
    const fresh = () => {
      const now = Math.floor(Date.now() / 1000);
      return Number.isSafeInteger(time) && time <= now + 5 && time >= now - 120;
    };
    if (!fresh()) return unavailable;
    const block = { blockHash: hash, requireCanonical: true };
    const code = await rpc('eth_getCode', [account, block]);
    if (code === '0x' || (typeof code === 'string' && /^0xef0100/i.test(code))) return needed;
    if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) return unavailable;
    const call = (data: string) => rpc('eth_call', [{ to: account, data }, block]);
    const [point, held] = await Promise.all([
      call(entryPointData),
      custodian ? call(encodeFunctionData({ abi, functionName: 'isCustodian', args: [custodian as Address] })) :
        passkeyDigest ? call(encodeFunctionData({ abi, functionName: 'hasPasskey', args: [passkeyDigest as Hex] })) : undefined,
    ]);
    if (!fresh() || typeof point !== 'string' || !/^0x0{24}[0-9a-f]{40}$/i.test(point)) return unavailable;
    if (point.slice(-40).toLowerCase() !== entryPoint.slice(2).toLowerCase()) return needed;
    if (custodian || passkeyDigest) {
      if (held === '0x' + '0'.repeat(64)) return denied;
      if (held !== '0x' + '0'.repeat(63) + '1') return unavailable;
    }
    return null;
  } catch { return unavailable; }
}
