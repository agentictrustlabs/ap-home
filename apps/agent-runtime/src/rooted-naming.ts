// This Worker's AgentNamingClient: names read at the root this deployment names (NAMES_ROOT_* vars; names-root-core.ts).
import { env } from 'cloudflare:workers';
import { namesRootFrom, rootedNamingClient, type NamesRoot } from './names-root-core.js';

let cached: { root: NamesRoot | null } | null = null;
export function namesRoot(): NamesRoot | null {
  if (!cached) {
    const e = (env ?? {}) as Record<string, unknown>;
    cached = { root: namesRootFrom({ rpcUrl: e.NAMES_ROOT_RPC_URL, chainId: e.NAMES_ROOT_CHAIN_ID, registry: e.NAMES_ROOT_REGISTRY, universalResolver: e.NAMES_ROOT_UNIVERSAL_RESOLVER }) };
  }
  return cached.root;
}
export const AgentNamingClient = rootedNamingClient(namesRoot);
export type AgentNamingClient = InstanceType<typeof AgentNamingClient>;
