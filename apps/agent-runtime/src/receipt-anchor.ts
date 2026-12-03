// SPEC 406 W2 — THE RECEIPT ANCHOR ON CHAIN. A finished run's PROV bundle (the JSON-LD `run.provenance:<runRef>`
// record) is digested canonically and anchored in the `ReceiptAnchorRegistry` from the runtime's harness agent — the
// same account that redeems mandates — with the intent digest the run was asked under and the mandate it presented.
// A run that left no transaction of its own (a read, a message, a build) is anchored too. What reaches the chain:
// three digests and the agent's address; never a word. A counterparty who holds the bundle recomputes the digest and
// reads `anchorOf(agent, digest)` with `readContract` (ADR-0012) — no runtime, no vault, no vendor between them and the proof.
import { encodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem';

const ANCHOR_TUPLE = { type: 'tuple', components: [{ name: 'anchoredBy', type: 'address' }, { name: 'at', type: 'uint64' }, { name: 'intentDigest', type: 'bytes32' }, { name: 'mandateRef', type: 'bytes32' }] } as const;
export const ANCHOR_ABI = [
  { type: 'function', name: 'anchor', stateMutability: 'nonpayable', inputs: [{ name: 'receiptDigest', type: 'bytes32' }, { name: 'intentDigest', type: 'bytes32' }, { name: 'mandateRef', type: 'bytes32' }], outputs: [] },
  // R917-C-3 (spec 408 §1.5): rows are keyed by WHO anchored — the reader names the agent from the receipt it holds.
  { type: 'function', name: 'anchorOf', stateMutability: 'view', inputs: [{ name: 'anchoredBy', type: 'address' }, { name: 'receiptDigest', type: 'bytes32' }], outputs: [ANCHOR_TUPLE] },
  { type: 'function', name: 'isAnchored', stateMutability: 'view', inputs: [{ name: 'anchoredBy', type: 'address' }, { name: 'receiptDigest', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;
/** The generation-1 registry (pre-spec-408): one row per digest, whoever anchored first. */
export const ANCHOR_ABI_GEN1 = [
  { type: 'function', name: 'anchorOf', stateMutability: 'view', inputs: [{ name: 'receiptDigest', type: 'bytes32' }], outputs: [ANCHOR_TUPLE] },
] as const;
export interface AnchorRow { anchoredBy: Address; at: bigint; intentDigest: Hex; mandateRef: Hex }
/** Read an anchor on either generation. On generation 1 the row is the digest's alone and `anchoredBy` is what the
 *  chain says — the caller compares it to the agent the receipt names. */
export async function readAnchor(
  client: { readContract(args: never): Promise<unknown> },
  registry: Address,
  generation: 1 | 2 | 3 | 4 | 5, // generations 3 (spec 410), 4 (spec 445) and 5 (spec 447) keep generation 2's `anchorOf(agent, digest)` shape
  anchoredBy: Address,
  digest: Hex,
): Promise<AnchorRow> {
  const row = generation === 1
    ? await client.readContract({ address: registry, abi: ANCHOR_ABI_GEN1, functionName: 'anchorOf', args: [digest] } as never)
    : await client.readContract({ address: registry, abi: ANCHOR_ABI, functionName: 'anchorOf', args: [anchoredBy, digest] } as never);
  return row as AnchorRow;
}
const EXECUTE_ABI = [{ type: 'function', name: 'execute', stateMutability: 'nonpayable', inputs: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }], outputs: [] }] as const;

/** Deterministic JSON: keys sorted at every level, no whitespace — the same bytes from any holder of the same document. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}
/** The bundle's digest: keccak256 over its stable JSON (bytes32 — what the registry keys on). */
export const bundleDigest = (bundle: unknown): Hex => keccak256(toBytes(stableStringify(bundle)));

export const ZERO32 = `0x${'0'.repeat(64)}` as Hex;

/** The harness agent's call: `execute(registry, 0, anchor(digest, intent, mandate))`. */
export function anchorCallData(registry: Address, digest: Hex, intentDigest: Hex, mandateRef: Hex): Hex {
  const inner = encodeFunctionData({ abi: ANCHOR_ABI, functionName: 'anchor', args: [digest, intentDigest, mandateRef] });
  return encodeFunctionData({ abi: EXECUTE_ABI, functionName: 'execute', args: [registry, 0n, inner] });
}

export interface AnchorReport { digest: Hex; registry: Address; anchoredBy: Address; txHash?: Hex; chainId?: number; error?: string }
