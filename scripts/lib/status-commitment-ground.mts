// WHAT THE STATUS COMMITMENT NEEDS ON THE TOWN CHAIN BEFORE THE ISSUER CAN ENROL (Ring 0 spec 465 §6.2.3).
//
// The issuer agent commits each head with ONE call, `resolver.setBytes32Property(issuer, predicate, commitment)`. The
// town's profile resolver accepts it only when
//   the issuer agent has a profile there   (`onlyRegistered`: the `issuer` step's agent type write makes it), and
//   the predicate is an ACTIVE term        of the ontology registry the resolver is bound to (`PredicateNotActive`).
// The second is the TOWN's act, by the registry's governor: an estate cannot register a term. Until both hold, the
// operation cannot be built, the sender answers `issuer_sender_unavailable`, and enrolment stays `pending` for ever
// with nothing to say why. The `issuer-enrol` step reads both first and says which is missing. `readContract` only.
import { createPublicClient, http, parseAbi, type Address, type Hex } from 'viem';
import { CHAIN_POLL_MS } from './chain-poll.mts';

const RESOLVER = parseAbi(['function isRegistered(address agent) view returns (bool)', 'function ONTOLOGY() view returns (address)']);
const ONTOLOGY = parseAbi(['function isActive(bytes32 id) view returns (bool)', 'function governor() view returns (address)']);

export interface CommitmentGround { agentRegistered: boolean; ontology: Address; predicateActive: boolean; governor: Address | null }
export type GroundReader = (input: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }) => Promise<unknown>;

export async function readCommitmentGround(read: GroundReader, pins: { issuer: Address; resolver: Address; predicate: Hex }): Promise<CommitmentGround> {
  const [agentRegistered, ontology] = await Promise.all([
    read({ address: pins.resolver, abi: RESOLVER, functionName: 'isRegistered', args: [pins.issuer] }),
    read({ address: pins.resolver, abi: RESOLVER, functionName: 'ONTOLOGY' }),
  ]);
  if (typeof ontology !== 'string' || !/^0x(?!0{40}$)[0-9a-fA-F]{40}$/.test(ontology)) throw new Error('the profile resolver names no ontology registry');
  const predicateActive = await read({ address: ontology as Address, abi: ONTOLOGY, functionName: 'isActive', args: [pins.predicate] });
  // Named for the report only. A registry without the read is said as unknown, never guessed.
  const governor = await read({ address: ontology as Address, abi: ONTOLOGY, functionName: 'governor' }).then((g) => (typeof g === 'string' ? g as Address : null), () => null);
  return { agentRegistered: agentRegistered === true, ontology: ontology as Address, predicateActive: predicateActive === true, governor };
}

/** Why the commitment cannot land, in the operator's words; null when it can. Pure. */
export function commitmentGroundMissing(g: CommitmentGround, pins: { issuer: string; resolver: string; predicate: string }): string | null {
  if (!g.agentRegistered) return `the issuer agent ${pins.issuer} has no profile at the town's resolver ${pins.resolver}: run the issuer step (it writes the agent's type), then this one`;
  if (!g.predicateActive) return `the town has not registered the status predicate ${pins.predicate} in its ontology registry ${g.ontology}: every status commitment reverts (PredicateNotActive). The registry's governor${g.governor ? ` ${g.governor}` : ''} registers it (registerTerm, datatype bytes32); this is the town operator's act, not the estate's. Then run this step again`;
  return null;
}

export const chainGroundReader = (rpcUrl: string): GroundReader => {
  const client = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(rpcUrl) });
  return (input) => client.readContract(input as never);
};
