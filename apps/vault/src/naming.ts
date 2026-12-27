/**
 * Server-side `.agent` name resolution for demo-mcp.
 *
 * Same principle as the browser demos: ONE `reverseResolveString` view
 * call via the package client — no `eth_getLogs` walk, no fallback to a
 * second resolution mechanism (ADR-0012 / ADR-0013).
 *
 * The name is a non-critical display label attached to read-tool
 * responses. A transport error (RPC down) yields `null` so the tool
 * still returns its data — that is graceful degradation of an optional
 * label, NOT a fallback to a different resolution path.
 */

import { namesRootFrom, rootedNamingClient } from './names-root-core.js';

interface NamingEnv {
  RPC_URL?: string;
  CHAIN_ID?: string;
  AGENT_NAME_REGISTRY?: string;
  AGENT_NAME_UNIVERSAL_RESOLVER?: string;
  NAMES_ROOT_RPC_URL?: string;
  NAMES_ROOT_CHAIN_ID?: string;
  NAMES_ROOT_REGISTRY?: string;
  NAMES_ROOT_UNIVERSAL_RESOLVER?: string;
}

export async function resolveAgentName(
  env: NamingEnv,
  address: string,
): Promise<string | null> {
  const { RPC_URL, CHAIN_ID, AGENT_NAME_REGISTRY, AGENT_NAME_UNIVERSAL_RESOLVER } = env;
  if (!RPC_URL || !CHAIN_ID || !AGENT_NAME_REGISTRY || !AGENT_NAME_UNIVERSAL_RESOLVER) {
    return null;
  }
  try {
    // A town rooted at AP Commons: the name (and its reverse) is read there (names-root-core.ts).
    const Client = rootedNamingClient(() => namesRootFrom({ rpcUrl: env.NAMES_ROOT_RPC_URL, chainId: env.NAMES_ROOT_CHAIN_ID, registry: env.NAMES_ROOT_REGISTRY, universalResolver: env.NAMES_ROOT_UNIVERSAL_RESOLVER }));
    const client = new Client({
      rpcUrl: RPC_URL,
      chainId: Number(CHAIN_ID),
      registry: AGENT_NAME_REGISTRY as `0x${string}`,
      universalResolver: AGENT_NAME_UNIVERSAL_RESOLVER as `0x${string}`,
    });
    return await client.reverseResolve(address as `0x${string}`);
  } catch {
    return null;
  }
}
