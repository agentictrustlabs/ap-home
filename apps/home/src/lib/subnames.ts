// NAMES UNDER MY NAME (spec 459 §4.7) — the owner of `alice.me` issues `family.alice.me` to an agent of its choosing,
// straight through `AgentNameRegistry.register(parentNode, label, owner, resolver, expiry)` from the owner's own
// agent. No fee and no gate: a subname is the parent owner's to give, and the registry's `msg.sender` check is the
// whole authority. A subname needs no DNS proof (spec 459 §4.7 N10) — only the registrable name does.
//
// TODO(spec 459 §4.7 N7): the published `@agenticprimitives/agent-naming` refuses names of three or more labels in
// `parseAgentName` / `namehash`. Until the release that fixes that is pinned here, a node is computed locally with the
// ENS algorithm (viem `namehash`) — the same function the registry's nodes are (checked for two-label names in the
// test). Switch back to the package's `namehash` when N7 lands.
import { namehash as ensNamehash, type Address, type Hex } from 'viem';
import { agentNameRegistryAbi, buildRegisterSubnameCall } from '@agenticprimitives/agent-naming';

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ZERO = '0x0000000000000000000000000000000000000000';

/** The node of any name, any depth (ENS namehash). */
export const nodeOf = (name: string): Hex => ensNamehash(name.trim().toLowerCase());

/** What is wrong with a subname label, or null. One label: a–z, 0–9 and hyphens, not at the ends, at most 63. */
export function subnameLabelProblem(label: string): string | null {
  const l = label.trim().toLowerCase();
  if (!l) return 'Choose a label.';
  if (l.includes('.')) return 'One label only — no dots.';
  if (!LABEL_RE.test(l)) return 'A label is a–z, 0–9 and hyphens, not at the ends.';
  return null;
}

export const childName = (label: string, parent: string): string => `${label.trim().toLowerCase()}.${parent.trim().toLowerCase()}`;

export interface Subname { label: string; name: string; node: Hex; owner: Address }

/** The minimal read surface (a viem PublicClient satisfies it). */
export interface RegistryReader {
  readContract(args: { address: Address; abi: typeof agentNameRegistryAbi; functionName: string; args: readonly unknown[] }): Promise<unknown>;
}

/** Who owns `name` on chain (zero address when nobody). */
export async function ownerOfName(reader: RegistryReader, registry: Address, name: string): Promise<Address> {
  return (await reader.readContract({ address: registry, abi: agentNameRegistryAbi, functionName: 'owner', args: [nodeOf(name)] })) as Address;
}

/** The names directly under `parent`, from the registry's own child index. */
export async function listSubnames(reader: RegistryReader, registry: Address, parent: string): Promise<Subname[]> {
  const parentNode = nodeOf(parent);
  const lhs = (await reader.readContract({ address: registry, abi: agentNameRegistryAbi, functionName: 'childLabelhashes', args: [parentNode] })) as Hex[];
  const rows = await Promise.all(lhs.map(async (lh) => {
    const node = (await reader.readContract({ address: registry, abi: agentNameRegistryAbi, functionName: 'childNode', args: [parentNode, lh] })) as Hex;
    const [label, owner] = await Promise.all([
      reader.readContract({ address: registry, abi: agentNameRegistryAbi, functionName: 'label', args: [node] }) as Promise<string>,
      reader.readContract({ address: registry, abi: agentNameRegistryAbi, functionName: 'owner', args: [node] }) as Promise<Address>,
    ]);
    return { label, name: label ? childName(label, parent) : `[${lh.slice(0, 10)}…].${parent}`, node, owner };
  }));
  return rows.filter((r) => r.owner.toLowerCase() !== ZERO).sort((a, b) => a.name.localeCompare(b.name));
}

/** The one call the parent's owner makes: register `label.<parent>` to `newOwner`, with the parent's resolver. */
export function buildIssueSubnameCall(input: { registry: Address; parent: string; label: string; newOwner: Address; resolver: Address | null }) {
  return buildRegisterSubnameCall({
    registry: input.registry, parentNode: nodeOf(input.parent), label: input.label.trim().toLowerCase(), newOwner: input.newOwner,
    ...(input.resolver && input.resolver.toLowerCase() !== ZERO ? { resolver: input.resolver } : {}),
  });
}
