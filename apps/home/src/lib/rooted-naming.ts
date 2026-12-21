// The Home's AgentNamingClient (server and browser): names read at the root this Home names (NEXT_PUBLIC_NAMES_ROOT_*,
// public facts: the root chain's gateway and its naming contracts; names-root-core.ts). Literal process.env reads so
// Next inlines them for the browser.
import { namesRootFrom, rootedNamingClient, type NamesRoot } from './names-root-core';

let cached: { root: NamesRoot | null } | null = null;
export function namesRoot(): NamesRoot | null {
  if (!cached) cached = { root: namesRootFrom({
    rpcUrl: process.env.NEXT_PUBLIC_NAMES_ROOT_RPC_URL, chainId: process.env.NEXT_PUBLIC_NAMES_ROOT_CHAIN_ID,
    registry: process.env.NEXT_PUBLIC_NAMES_ROOT_REGISTRY, universalResolver: process.env.NEXT_PUBLIC_NAMES_ROOT_UNIVERSAL_RESOLVER,
  }) };
  return cached.root;
}
export const AgentNamingClient = rootedNamingClient(namesRoot);
export type AgentNamingClient = InstanceType<typeof AgentNamingClient>;
