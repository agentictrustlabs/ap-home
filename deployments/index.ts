// Operator-reviewed addresses are independent of the npm ABI release.
import base from './base-sepolia.json';
import faith from './faithchain.json';
import hope from './hopechain.json';
import frontRange from './fr-town-2.json';
import hn from './hn-town.json';

const networks = { 'base-sepolia': base, faithchain: faith, hopechain: hope, 'fr-town-2': frontRange, 'hn-town': hn };
export function getDeployments(network: string) {
  if (!Object.hasOwn(networks, network)) throw Error('No reviewed deployment for ' + network);
  return networks[network as keyof typeof networks];
}
