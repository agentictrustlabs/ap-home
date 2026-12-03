// THE PRINCIPAL'S SOURCED FACTS (aims-w2 H12; spec 448 §0, N-1 + review H-1/M-2/R2-1).
//
// The loop counts a principal's OWN voice as a second party only when she is a Person — and "she is a Person" is never a
// flag a caller sets: `harness.chainPrincipalFacts` reads it from storage, and `orchestration.judgeApprovals` lets each
// fact refuse alone. This module binds those readers to this deployment's chain, one view call each, never a log scan
// (ADR-0012), and every read that fails THROWS (an unread fact is not an absent one — ADR-0013):
//   - agentTypeOf     the `atl:agentType` record on the SA subject (naming's derived-type read);
//   - codeOf          the account's code (a Smart Agent, not an EIP-7702 designator or a bare key);
//   - edgesOf         EVERY relationship edge whose subject is the account, in every status, read completely;
//   - namesOf         the primary typed name (names held in the past are not in storage — the stated residual);
//   - custodyOf       CustodyPolicy `custodyMode`, the account's `custodianCount` and `passkeyCount`;
//   - approvalPolicyOf no declared-approval-policy record exists in this deployment: `{ declared: false }`, said
//                      explicitly (Ring 0 refuses a silent "none").
import { chainPrincipalFacts } from '@agenticprimitives/harness';
import type { PrincipalFactsPort } from '@agenticprimitives/orchestration';
import { RELATIONSHIP_TYPE, RELATIONSHIP_TYPE_IRI } from '@agenticprimitives/agent-relationships';
import type { Address, Hex } from 'viem';

const EDGES_BY_SUBJECT_ABI = [{ type: 'function', name: 'getEdgesBySubject', stateMutability: 'view', inputs: [{ name: 'subject', type: 'address' }], outputs: [{ type: 'bytes32[]' }] }] as const;
const GET_EDGE_ABI = [{ type: 'function', name: 'getEdge', stateMutability: 'view', inputs: [{ name: 'edgeId', type: 'bytes32' }], outputs: [
  { type: 'tuple', components: [
    { name: 'edgeId', type: 'bytes32' }, { name: 'subject', type: 'address' }, { name: 'object_', type: 'address' },
    { name: 'relationshipType', type: 'bytes32' }, { name: 'status', type: 'uint8' }, { name: 'createdBy', type: 'address' },
    { name: 'createdAt', type: 'uint64' }, { name: 'updatedAt', type: 'uint64' },
    { name: 'metadataURI', type: 'string' }, { name: 'metadataHash', type: 'bytes32' },
  ] },
] }] as const;
const ACCOUNT_COUNTS_ABI = [
  { type: 'function', name: 'custodianCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'passkeyCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const;
const CUSTODY_MODE_ABI = [{ type: 'function', name: 'custodyMode', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint8' }] }] as const;

const STATUS = ['none', 'proposed', 'active', 'revoked'] as const;
/** At most this many `getEdge` reads in flight at once (review F8). */
export const EDGE_READ_BATCH = 8;
const isAddr = (a: unknown): a is Address => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);

/** Relationship type hash → the IRI the ontology names it by (the charter edge is the one fact the judgement reads). */
const RELATION_IRI = new Map<string, string>(
  (Object.keys(RELATIONSHIP_TYPE) as Array<keyof typeof RELATIONSHIP_TYPE>)
    .filter((k) => k in RELATIONSHIP_TYPE_IRI)
    .map((k) => [String(RELATIONSHIP_TYPE[k]).toLowerCase(), String((RELATIONSHIP_TYPE_IRI as Record<string, string>)[k])]),
);

export interface PrincipalFactsReads {
  readContract: (args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }) => Promise<unknown>;
  getCode: (args: { address: Address }) => Promise<Hex | undefined>;
  /** `atl:agentType` on the SA subject; null when the record says nothing. Throws when it cannot be read. */
  derivedTypeOf: (agent: Address) => Promise<string | null>;
  /** The primary name (reverse record); null when none. Throws when it cannot be read. */
  primaryNameOf: (agent: Address) => Promise<string | null>;
  relationships?: string;
  custodyPolicy?: string;
}

/** The `PrincipalFactsPort` over this deployment's chain, or null when it cannot read the facts (then her own voice never
 *  counts — the loop says so). */
export function principalFactsFor(r: PrincipalFactsReads): PrincipalFactsPort | null {
  if (!isAddr(r.relationships)) return null;
  const relationships = r.relationships as Address;
  return chainPrincipalFacts({
    agentTypeOf: (agent) => r.derivedTypeOf(agent as Address),
    codeOf: async (agent) => (await r.getCode({ address: agent as Address })) ?? '0x',
    edgesOf: async (agent) => {
      const ids = (await r.readContract({ address: relationships, abi: EDGES_BY_SUBJECT_ABI, functionName: 'getEdgesBySubject', args: [agent] })) as Hex[];
      if (!Array.isArray(ids)) throw new Error('the edge list was not read');
      // Read completely, EDGE_READ_BATCH at a time (review F8): an account with many edges must not open hundreds of
      // concurrent subrequests from one Worker invocation. Every edge is still read; a failed read still throws.
      const edges: Array<{ object: string; relations: string[]; status: string }> = [];
      for (let i = 0; i < ids.length; i += EDGE_READ_BATCH) {
        edges.push(...await Promise.all(ids.slice(i, i + EDGE_READ_BATCH).map(async (id) => {
          const e = (await r.readContract({ address: relationships, abi: GET_EDGE_ABI, functionName: 'getEdge', args: [id] })) as { object_: string; relationshipType: string; status: number };
          const type = String(e.relationshipType).toLowerCase();
          return { object: String(e.object_).toLowerCase(), relations: [RELATION_IRI.get(type) ?? type], status: STATUS[Number(e.status)] ?? `status-${Number(e.status)}` };
        })));
      }
      return { total: ids.length, edges };
    },
    namesOf: async (agent) => {
      const primary = await r.primaryNameOf(agent as Address);
      return { primary: primary ?? null, names: primary ? [primary] : [] };
    },
    custodyOf: async (agent) => {
      const [c, p] = await Promise.all([
        r.readContract({ address: agent as Address, abi: ACCOUNT_COUNTS_ABI, functionName: 'custodianCount' }),
        r.readContract({ address: agent as Address, abi: ACCOUNT_COUNTS_ABI, functionName: 'passkeyCount' }),
      ]);
      // No CustodyPolicy on this estate ⇒ every account is self-governed (mode 0) — a fact of the deployment, not a guess.
      const mode = isAddr(r.custodyPolicy)
        ? Number(await r.readContract({ address: r.custodyPolicy as Address, abi: CUSTODY_MODE_ABI, functionName: 'custodyMode', args: [agent] }))
        : 0;
      return { mode, custodianCount: Number(c), passkeyCount: Number(p) };
    },
    approvalPolicyOf: async () => ({ declared: false }),
  });
}
