// Taken unchanged from @agenticprimitives/contracts 1.0.0-alpha.50, the last release that carried deployment records.
import { CONTRACTS as BASE_SEPOLIA } from './base-sepolia.js';
export { BASE_SEPOLIA };
import { CONTRACTS as FAITHCHAIN } from './faithchain.js';
export { FAITHCHAIN };
import { CONTRACTS as FAITHCHAIN_5 } from './faithchain-5.js';
export { FAITHCHAIN_5 };
import { CONTRACTS as HOPECHAIN } from './hopechain.js';
export { HOPECHAIN };
import { CONTRACTS as PAYMASTER_ANVIL } from './paymaster-anvil.js';
export { PAYMASTER_ANVIL };
import { CONTRACTS as REGISTRIES_BASE_SEPOLIA } from './registries-base-sepolia.js';
export { REGISTRIES_BASE_SEPOLIA };
import { CONTRACTS as REGISTRIES_HOPECHAIN } from './registries-hopechain.js';
export { REGISTRIES_HOPECHAIN };

import { CONTRACTS as FRONT_RANGE } from './fr-town-2.js';
import { CONTRACTS as HN_TOWN } from './hn-town.js';
export { FRONT_RANGE, HN_TOWN };

const TABLE = {
  "fr-town-2": FRONT_RANGE,
  "hn-town": HN_TOWN,
  "base-sepolia": BASE_SEPOLIA,
  "faithchain": FAITHCHAIN,
  "faithchain-5": FAITHCHAIN_5,
  "hopechain": HOPECHAIN,
  "paymaster-anvil": PAYMASTER_ANVIL,
  "registries-base-sepolia": REGISTRIES_BASE_SEPOLIA,
  "registries-hopechain": REGISTRIES_HOPECHAIN,
};

export function getDeployments(network) {
  const c = Object.hasOwn(TABLE, network) ? TABLE[network] : undefined;
  if (!c) throw new Error('[@ap-home/deployments] no deployments for network ' + network);
  return c;
}
