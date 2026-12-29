// Spec 470. A person Ask turn can read one verified assignment. The approved
// behavior guides the answer. It supplies neither tools nor access to records.
import type { AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import { addr } from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';
import steward from '../../../.agentic/definitions/agentic-trust/person-steward.json';
import { loadPlaybookOutcome } from './playbook-aliases.js';
import { PINNED_DEFINITIONS } from './playbook-approval.js';

const key = 'archetype.assignment';
const defaultKey = 'agentic-trust/person-steward';
const defaultAssignment = {
  type: 'ap.archetype-assignment.v1',
  archetypeId: steward.archetypeId,
  archetypeVersion: steward.archetypeVersion,
  definitionDigest: PINNED_DEFINITIONS.find(p => p.key === defaultKey)?.digest,
  definition: steward,
};

type Assignment = {
  type: string; agentSa?: string; archetypeId: string; archetypeVersion: string;
  definitionDigest: string; definition: AgentHarnessDefinitionV1;
};

export interface PersonAskPlaybook {
  source: 'assigned' | 'default';
  label: string;
  digest: string;
  archetypeId: string;
  archetypeVersion: string;
  instructions: string;
}

const refused = (): never => { throw new Error('person_playbook_refused'); };

// A regular Home assignment is scoped by the owner's vault. If it also names
// the assigned agent, both identities must match. Discard all other metadata.
function snapshot(raw: unknown, owner: Hex) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refused();
  const { type, agentSa, archetypeId, archetypeVersion, definitionDigest, definition } = raw as Assignment;
  if (type !== 'ap.archetype-assignment.v1' || (agentSa !== undefined &&
      (typeof agentSa !== 'string' || agentSa.toLowerCase() !== owner)) ||
      !definition || archetypeId !== definition.archetypeId || archetypeVersion !== definition.archetypeVersion ||
      !Array.isArray(definition.applicableAgentTypes) || !definition.applicableAgentTypes.includes('person') ||
      !PINNED_DEFINITIONS.some(p => p.digest === definitionDigest)) return refused();
  return { type, archetypeId, archetypeVersion, definitionDigest, definition };
}

/** Only an authenticated read of null selects Home's shipped default. A failed
 * read, an unapproved assignment or a loader refusal always stops the turn. */
export async function loadPersonAskPlaybook(
  agent: Hex, read: (subject: string, recordType: string) => Promise<unknown>,
): Promise<PersonAskPlaybook> {
  if (!addr.safeParse(agent).success) return refused();
  let raw: unknown;
  try { raw = await read(agent, key); }
  catch { throw new Error('person_playbook_unavailable'); }
  try {
    const record = snapshot(raw === null ? defaultAssignment : raw, agent);
    const outcome = await loadPlaybookOutcome(async (subject, type) => {
      if (subject !== agent || type !== key) return refused();
      return record;
    }, agent, () => {}, 'snapshot');
    if (outcome.kind !== 'loaded') return refused();
    const { digest, archetypeId, archetypeVersion, instructions } = outcome.playbook;
    if (digest !== record.definitionDigest || !instructions?.trim()) return refused();
    const label = archetypeId.split('+').map(id => id.slice(id.lastIndexOf('/') + 1)
      .replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase())).join(' + ');
    return { source: raw === null ? 'default' : 'assigned', label, digest, archetypeId, archetypeVersion, instructions };
  } catch { return refused(); }
}
