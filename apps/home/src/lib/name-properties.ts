// Naming-record property management (spec 314 W3). The naming records are
// ontology-registered attributes (SHACL-shaped on-chain: the resolver validates
// every write against the OntologyTermRegistry). This module is the app seam:
//   read  — AgentNamingClient.getRecords (universal-resolver reads, one mechanism)
//   write — encodeRecords (TS mirror of the on-chain shape, fail-loud pre-sign)
//           → buildRecordCalls → ONE batched gasless userOp by the name's own SA
//           (`msg.sender == owner(node)`), then the discovery re-index trigger.
import { PREDICATE_ID, agentNameRegistryAbi, agentNameUniversalResolverAbi, buildRecordCalls, encodeRecords, namehash, type AgentNameRecords } from '@agenticprimitives/agent-naming';
import { AgentNamingClient } from './rooted-naming';
import type { Address } from '@agenticprimitives/types';
import { createPublicClient, http } from 'viem';
import { publicNameFields, publicNameProposal, type PublicNameKey, type PublicNameProposal } from './public-name-proposal';
import { CHAIN, CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from './chain';
import { executeCalls, type SignHash } from '../connect-client';

/** The steward-editable predicates. System predicates (addr, agentKind, custodyPolicy,
 *  passkeyCredentialDigest, connection records) keep their dedicated ceremonies. */
export const EDITABLE_PROPS = [
  { key: 'displayName', label: 'Display name', hint: 'Human-readable name shown in search and profiles' },
  { key: 'a2aEndpoint', label: 'A2A endpoint', hint: 'HTTPS URL other agents use to reach this agent' },
  { key: 'mcpEndpoint', label: 'MCP endpoint', hint: 'HTTPS URL for this agent\u2019s MCP tools' },
  { key: 'metadataUri', label: 'Metadata URI', hint: 'Link to an extended agent card / metadata document' },
  { key: 'nativeId', label: 'Native id (CAIP-10)', hint: `e.g. eip155:${CHAIN_ID}:0x\u2026 \u2014 validated against the CAIP-10 grammar` },
] as const satisfies ReadonlyArray<{ key: keyof AgentNameRecords; label: string; hint: string }>;

export type EditablePropKey = (typeof EDITABLE_PROPS)[number]['key'];

function namingClient(): AgentNamingClient {
  return new AgentNamingClient({
    rpcUrl: DEFAULT_RPC_URL,
    chainId: CHAIN_ID,
    registry: CONTRACTS.agentNameRegistry,
    universalResolver: CONTRACTS.agentNameUniversalResolver,
  });
}

export async function readNameRecords(name: string): Promise<AgentNameRecords> {
  return namingClient().getRecords(name);
}

/** Write ONLY the changed string properties, SHACL-validated twice (TS mirror here,
 *  OntologyTermRegistry on-chain), as one batched sponsored userOp. */
export async function writeNameProperties(
  sa: Address,
  name: string,
  changes: Partial<Record<EditablePropKey, string>>,
  signHash: SignHash,
): Promise<{ ok: true; txHash?: `0x${string}` } | { ok: false; error: string }> {
  const records: AgentNameRecords = {};
  for (const { key } of EDITABLE_PROPS) {
    const v = changes[key];
    if (v !== undefined) records[key] = v.trim() as never;
  }
  return writeRecords(sa, name, records, signHash);
}

async function writeRecords(sa: Address, name: string, records: AgentNameRecords, signHash: SignHash) {
  if (Object.keys(records).length === 0) return { ok: true as const };
  try {
    encodeRecords(records); // fail-loud validation (CAIP-10 grammar etc.) BEFORE any prompt
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
  const calls = buildRecordCalls({ resolver: CONTRACTS.agentNameResolver, node: namehash(name), records });
  const res = await executeCalls(sa, signHash, calls);
  return res;
}

export type PublicProfile = Record<PublicNameKey, string>;

// Read only the three public strings being reviewed. A primary name must point
// both ways, be owned by this person, and use the resolver this Home writes.
export async function readPublicProfile(sa: Address, name: string): Promise<PublicProfile> {
  const naming = namingClient();
  const rpc = createPublicClient({ chain: CHAIN, transport: http(DEFAULT_RPC_URL) });
  const node = namehash(name);
  const registry = { abi: agentNameRegistryAbi, address: CONTRACTS.agentNameRegistry, args: [node] } as const;
  const [primary, address, owner, resolver, values] = await Promise.all([
    naming.reverseResolve(sa),
    naming.resolveName(name),
    rpc.readContract({ ...registry, functionName: 'owner' }),
    rpc.readContract({ ...registry, functionName: 'resolver' }),
    rpc.readContract({
      address: CONTRACTS.agentNameUniversalResolver,
      abi: agentNameUniversalResolverAbi,
      functionName: 'resolveStringBatch',
      args: [node, publicNameFields.map(({ key }) => PREDICATE_ID[key])],
    }),
  ]);
  if (primary !== name || address?.toLowerCase() !== sa.toLowerCase() || owner.toLowerCase() !== sa.toLowerCase() ||
      resolver.toLowerCase() !== CONTRACTS.agentNameResolver.toLowerCase() || values.length !== publicNameFields.length)
    throw Error('Public name does not match this account.');
  return Object.fromEntries(publicNameFields.map(({ key }, i) => [key, values[i]])) as PublicProfile;
}

// Verify the live record again after review. The browser never receives a
// transaction to sign from the app. It constructs only the fields shown here.
export async function publishPublicProfile(
  sa: Address, proposal: PublicNameProposal, previous: PublicProfile, sign: SignHash, current: () => boolean,
): Promise<'published' | 'changed' | 'pending'> {
  const parsed = publicNameProposal(proposal);
  if ('error' in parsed || !current()) throw Error('Invalid public request.');
  const { name, changes } = parsed;
  const before = await readPublicProfile(sa, name);
  const fields = publicNameFields.filter(({ key }) => changes[key] !== undefined);
  if (fields.some(({ key }) => before[key] !== previous[key])) return 'changed';
  const edits = fields.filter(({ key }) => changes[key] !== before[key]);
  if (!edits.length) return 'published';
  if (!current()) throw Error('Stale approval.');
  const result = await writeRecords(sa, name, Object.fromEntries(edits.map(({ key }) => [key, changes[key]])), async (hash) => {
    if (!current()) throw Error('Stale approval.');
    const signature = await sign(hash);
    if (!current()) throw Error('Stale approval.');
    return signature;
  });
  if (!result.ok) throw Error('Could not confirm publication.');
  // The discovery indexer watches these writes. Check the resolver directly
  // so a delayed index never causes an unnecessary second signature.
  const saved = await readPublicProfile(sa, name).catch(() => null);
  return saved && edits.every(({ key }) => saved[key] === changes[key]) ? 'published' : 'pending';
}
