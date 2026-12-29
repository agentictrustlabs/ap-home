// PLAYBOOK ALIASES — the capability ids a stored playbook may still name from before a rename, read as the ids the
// runtime runs today. A playbook is compiled from an archetype and kept in the agent's vault; it is not rewritten when a
// capability is renamed, so without this an agent whose playbook says `person.contact.invite` would silently stop being
// offered "add a friend" (spec 401 §10 renamed it `person.friend.add`). Behaviour only: the playbook narrows what is
// OFFERED; the mandate gate is untouched, and an alias never adds a capability the playbook did not name.
import { createPlaybookLoader, type loadPlaybook as loadStoredPlaybook, type PlaybookLoadOutcome, type PlaybookRefusal } from '@agenticprimitives/harness';
import { withCurrentDefault } from './playbook-follows-default';
import { isApproved, PINNED_DEFINITIONS } from './playbook-approval';

/**
 * Spec 450 §9.4, decision D2 — what the loader does with a definition whose acts declare no adapter: `'refuse'`, the
 * rule. A definition with such an act loads nothing (refused, named, never "no playbook"), and the offer withholds every
 * act without an adapter, built-ins included. The dated `'report'` setting (knob `missingAdapter-report`, 2026-12-03)
 * ended when the ~/skills adapter declarations were republished, recompiled by the corpus service and re-pinned here
 * (aims-w2 H14); `scripts/verify-aims-adapter-census.mts` proves it on the live estate. Passed explicitly, as before.
 */
export const MISSING_ADAPTER_POLICY = 'refuse' as const;

/**
 * Spec 450 §2 condition 6 / M17 — THE PLAYBOOK CENSUS this runtime publishes on `/health.playbooks`: the policy its
 * loader and its offer run under, and every definition it may load (the pinned set). It does not judge them: the gate
 * `scripts/verify-aims-adapter-census.mts` validates each digest against its committed snapshot itself, so what this
 * says is only what the bundle holds. Public facts only (digests the registry serves); no agent, no record.
 */
export function playbookCensus(): { missingAdapter: typeof MISSING_ADAPTER_POLICY; pinned: Array<{ key: string; digest: string }> } {
  return { missingAdapter: MISSING_ADAPTER_POLICY, pinned: PINNED_DEFINITIONS.map((d) => ({ ...d })) };
}

/** Old id → the id it now is. One direction; never a second name for a live capability. */
export const CAPABILITY_ALIASES: Readonly<Record<string, string>> = {
  'person.contact.invite': 'person.friend.add',
  'person.contact.remove': 'person.friend.remove',
  // The one-sided list is gone; what a person asks it for is their friends.
  'person.contact.list': 'person.friend.list',
};

/** The arguments a renamed capability now names (old arg → new arg), per new id. */
const ARG_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'person.friend.add': { contact: 'friend', role: 'type' },
  'person.friend.remove': { contact: 'friend' },
};

export const canonicalCapabilityId = (id: string): string => CAPABILITY_ALIASES[id] ?? id;

/** A step's arguments under the capability's current argument names (a run parked before the rename carries the old). */
export function canonicalArgs(toolId: string, args: Record<string, unknown>): Record<string, unknown> {
  const map = ARG_ALIASES[canonicalCapabilityId(toolId)];
  if (!map) return args;
  const out: Record<string, unknown> = { ...args };
  for (const [from, to] of Object.entries(map)) if (from in out && !(to in out)) { out[to] = out[from]; delete out[from]; }
  return out;
}

type Scope = NonNullable<Awaited<ReturnType<typeof loadStoredPlaybook>>>;

/** A loaded playbook with every aliased id read as its current id — capability ids, tool contracts (their argument
 *  names too), specialists and declared effects. A current id already present wins over an aliased one. */
export function withCapabilityAliases<T extends Scope | null>(pb: T): T {
  if (!pb) return pb;
  const capabilityIds = new Set([...pb.capabilityIds].map(canonicalCapabilityId));
  let tools = pb.tools;
  if (tools) {
    const next: NonNullable<Scope['tools']> = {};
    for (const [id, t] of Object.entries(tools)) {
      const to = canonicalCapabilityId(id);
      if (to === id) { next[id] = t; continue; }
      if (tools[to]) continue;
      // AN ALIASED CONTRACT SPEAKS THE OLD ARGUMENTS: its input schema says `contact` is required, its carries and its
      // interaction binding name `role`, its utterances fill them. Kept, the Ask asks the person for a "contact" the
      // screen never sends (2026-10-26, live). So only its WORDS travel — description, verbs, answers — and everything
      // that names an argument is dropped, leaving the running capability's own (current) declaration in force.
      const { inputSchema: _s, carries: _c, utterances: _u, interaction: _i, capability: _cap, invoke: _inv, ...words } = t as typeof t & Record<string, unknown>;
      next[to] = { ...words, id: to } as typeof t;
    }
    tools = next;
  }
  const specialists = pb.specialists?.map((s) => ({ ...s, capability: canonicalCapabilityId(s.capability) }));
  const declaredEffects = pb.declaredEffects ? Object.fromEntries(Object.entries(pb.declaredEffects).map(([id, v]) => [canonicalCapabilityId(id), v])) : undefined;
  return { ...pb, capabilityIds, ...(tools ? { tools } : {}), ...(specialists ? { specialists } : {}), ...(declaredEffects ? { declaredEffects } : {}) } as T;
}

type Read = ((subject: string, recordType: string) => Promise<unknown>) | undefined;
type Log = (line: string) => void;

/** A REFUSED playbook (a record exists and did not load). Never the same answer as "this agent has no playbook". */
export class PlaybookRefusedError extends Error {
  readonly reason: PlaybookRefusal;
  readonly detail: string;
  readonly agent: string;
  readonly missingAdapters?: string[];
  constructor(agent: string, out: Extract<PlaybookLoadOutcome, { kind: 'refused' }>) {
    super(`the playbook of ${agent} was refused (${out.reason}): ${out.detail}`);
    this.name = 'PlaybookRefusedError';
    this.reason = out.reason; this.detail = out.detail; this.agent = agent;
    if (out.missingAdapters?.length) this.missingAdapters = out.missingAdapters;
  }
}

/**
 * THE ONE LOADER (aims-w2 H7): harness `createPlaybookLoader` over the agent's record port, the deployment's pinned
 * digests (`isApproved`), the corpus-follows-default read, and an EXPLICIT `missingAdapter` policy. Answers the
 * harness's outcome — `loaded` (aliases applied) | `none` | `refused` — and says every refusal on `console.error`
 * whatever `log` the caller passed: a refusal is never quiet. The scoped person Ask reader can require an exact
 * snapshot (no registry refresh or recomposition). Both modes use the same approval, adapter and alias checks.
 */
export async function loadPlaybookOutcome(
  read: Read, agent: string, log: Log = console.log, mode: 'follow-current' | 'snapshot' = 'follow-current',
): Promise<PlaybookLoadOutcome> {
  if (!read) {
    const out = { kind: 'refused', reason: 'record-unreadable', detail: 'no record port is bound for this agent (no vault)' } as const;
    console.error(`[playbook] REFUSED ${agent}: ${out.reason} — ${out.detail}`);
    return out;
  }
  const following = (async (subject: string, key: string) => {
    const raw = await read(subject, key);
    return key === 'archetype.assignment' ? withCurrentDefault(raw, String(agent), log) : raw;
  });
  const loader = createPlaybookLoader({ readSubjectRecord: mode === 'snapshot' ? read : following, isApproved, log, missingAdapter: MISSING_ADAPTER_POLICY });
  const out = await loader(String(agent));
  if (out.kind === 'loaded') return { kind: 'loaded', playbook: withCapabilityAliases(out.playbook) };
  if (out.kind === 'refused') console.error(`[playbook] REFUSED ${agent}: ${out.reason} — ${out.detail}${out.missingAdapters?.length ? ` (acts without an adapter: ${out.missingAdapters.join(', ')})` : ''}`);
  return out;
}

/**
 * `loadPlaybook`, with the aliases applied: the agent's playbook, or `null` when it has NONE (no assignment record).
 * A refused playbook THROWS `PlaybookRefusedError` — a caller that runs on regardless says so in code
 * (`playbookOrBare(where)`), never by a blanket `.catch(() => null)`.
 */
export async function loadPlaybook(read: Read, agent: string, log?: Log): Promise<Scope | null> {
  const out = await loadPlaybookOutcome(read, agent, log ?? console.log);
  if (out.kind === 'loaded') return out.playbook;
  if (out.kind === 'none') return null;
  throw new PlaybookRefusedError(agent, out);
}

/**
 * The named handler for a caller that may run without the playbook when it was REFUSED (a card, a vocabulary, a warm
 * read): it says where, loudly, and answers `null`. Any other error (a bug) is rethrown, never read as "no playbook".
 */
export const playbookOrBare = (where: string) => (e: unknown): null => {
  if (e instanceof PlaybookRefusedError) {
    console.error(`[playbook] ${where}: running WITHOUT the refused playbook of ${e.agent} (${e.reason}) — ${e.detail}`);
    return null;
  }
  throw e;
};
