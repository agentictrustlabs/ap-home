/**
 * NAMES AT THE ROOT (spec 459 I1 + §5a S6/S9; wave N4). A town rooted at AP Commons keeps every public name on Commons,
 * while the agent's TYPE (`atl:agentType`, the profile resolver) and its account stay on the town's chain. This is
 * `AgentNamingClient` with that split: when the deployment names a root chain other than the client's own, the four
 * NAME reads (resolveName, reverseResolve, getRecords, recordExists) go to the root's registry and universal
 * resolver; readDerivedType and every write stay on this chain. checkTypedName / resolveTyped / getConnectionInfo /
 * findUniqueLabel compose those reads, so they follow. No root named ⇒ exactly the package's client.
 *
 * Found by the AIMS gates on fr-estate-5: the runtime answered "no Smart Agent for mayawz8m49.me" for a name that
 * resolves on Commons. A root half-configured is refused (ADR-0013): it never quietly reads the local table instead.
 */
import { AgentNamingClient as PackageNamingClient, type AgentNamingClientOpts } from '@agenticprimitives/agent-naming';

export interface NamesRoot { rpcUrl: string; chainId: number; registry: `0x${string}`; universalResolver: `0x${string}` }

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** The root from four settings, all or none. */
export function namesRootFrom(v: { rpcUrl?: unknown; chainId?: unknown; registry?: unknown; universalResolver?: unknown }): NamesRoot | null {
  const rpcUrl = String(v.rpcUrl ?? '').trim();
  const chain = String(v.chainId ?? '').trim();
  const registry = String(v.registry ?? '').trim();
  const universalResolver = String(v.universalResolver ?? '').trim();
  if (!rpcUrl && !chain && !registry && !universalResolver) return null;
  const chainId = Number(chain);
  if (!/^https?:\/\//.test(rpcUrl) || !Number.isInteger(chainId) || chainId <= 0 || !ADDR.test(registry) || !ADDR.test(universalResolver)) {
    throw new Error('NAMES_ROOT_* is set but incomplete: the rpc url, chain id, registry and universal resolver are all needed');
  }
  return { rpcUrl, chainId, registry: registry as `0x${string}`, universalResolver: universalResolver as `0x${string}` };
}

/** The package client with the root split. Which root (if any) comes from the subclass `rootedNamingClient` makes. */
export class RootedNamingClient extends PackageNamingClient {
  static rootOf: () => NamesRoot | null = () => null;
  private readonly atRoot: PackageNamingClient | null;
  constructor(opts: AgentNamingClientOpts) {
    super(opts);
    const r = (this.constructor as typeof RootedNamingClient).rootOf();
    this.atRoot = r && r.chainId !== opts.chainId
      ? new PackageNamingClient({ rpcUrl: r.rpcUrl, chainId: r.chainId, registry: r.registry, universalResolver: r.universalResolver })
      : null;
  }
  override resolveName(name: string) { return this.atRoot ? this.atRoot.resolveName(name) : super.resolveName(name); }
  override reverseResolve(agent: `0x${string}`) { return this.atRoot ? this.atRoot.reverseResolve(agent) : super.reverseResolve(agent); }
  override getRecords(name: string) { return this.atRoot ? this.atRoot.getRecords(name) : super.getRecords(name); }
  override recordExists(node: `0x${string}`) { return this.atRoot ? this.atRoot.recordExists(node) : super.recordExists(node); }
}

/** The class, over a function that says what root (if any) this deployment names. */
export function rootedNamingClient(rootOf: () => NamesRoot | null): typeof RootedNamingClient {
  class AgentNamingClient extends RootedNamingClient {}
  AgentNamingClient.rootOf = rootOf;
  return AgentNamingClient;
}
