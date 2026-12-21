// WHAT A NAME COSTS ON AP COMMONS — read from the Commons registrar that sells it, never from a table.
//
// AP Commons' priced registrars are the federation's (`ap-studio federation names`: a flat 10 APrim a name today), and
// the claim reverts unless the ticket carries exactly `PricedSubregistry.priceOf(label)` (WrongPrice). The package's
// table (`@agenticprimitives/agent-naming` priceOf) is a town's own coin's prices, not Commons': a ticket priced from
// it was refused on Commons and refunded (fr-estate-5, 8 vs 10). So the desk's price is the chain's answer.
import { createPublicClient, http, parseAbi, type Address } from 'viem';

const FEDERATION_WELL_KNOWN = 'https://federation.agenticprimitives.foundation/.well-known/ap-federation.json';
const ABI = parseAbi(['function priceOf(string label) view returns (uint256)']);
let gatewayCache: { url: string; at: number } | null = null;

/** AP Commons' public gateway, as the federation publishes it (cached for ten minutes). */
export async function commonsGateway(fetchFn: typeof fetch = fetch): Promise<string> {
  if (gatewayCache && Date.now() - gatewayCache.at < 600_000) return gatewayCache.url;
  const j = await (await fetchFn(FEDERATION_WELL_KNOWN, { signal: AbortSignal.timeout(10_000) })).json() as { naming?: { gateway?: string } };
  const url = j.naming?.gateway;
  if (!url || !/^https:\/\//.test(url)) throw new Error('the federation does not publish AP Commons\' gateway');
  gatewayCache = { url, at: Date.now() };
  return url;
}

/** `label`'s price in APrim base units on the Commons registrar `subregistry`. `localRpc` is used when Commons is this
 *  Home's own chain. Throws the registrar's refusal (a label too short) as it is. */
export async function commonsPriceOf(o: { subregistry: Address; label: string; commonsChainId: number; chainId: number; localRpc?: string; fetchFn?: typeof fetch }): Promise<bigint> {
  const rpc = o.commonsChainId === o.chainId && o.localRpc ? o.localRpc : await commonsGateway(o.fetchFn);
  const pc = createPublicClient({ transport: http(rpc, { retryCount: 1 }) });
  return pc.readContract({ address: o.subregistry, abi: ABI, functionName: 'priceOf', args: [o.label] });
}
