import type { EstateServicesPublic } from './estate-services';

export type PersonNameRoute = 'checking' | 'local' | 'commons' | 'unavailable';

/** A missing desk must never turn a remote name into a local commit. */
export function personNameRoute(
  chain: number, root: number | undefined, cfg: EstateServicesPublic | null | undefined, tld: string,
): PersonNameRoute {
  if (cfg === undefined) return 'checking';
  const coin = cfg?.coin;
  if (coin && (coin.chainId !== chain || (root !== undefined && coin.commonsChainId !== root))) return 'unavailable';
  if ((root ?? coin?.commonsChainId ?? chain) === chain) return 'local';
  return coin?.commonsSubregistries?.[tld] ? 'commons' : 'unavailable';
}
