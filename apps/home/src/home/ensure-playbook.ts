// THE AGENT THAT WAS BORN BEFORE PLAYBOOKS — spec 354 §3, the self-heal.
//
// A person onboarded before `bornWithPlaybook` existed (or whose assignment was refused then, best-effort) has an
// agent with NO playbook: it runs the bare harness, which offers none of the contracts a domain author wrote —
// so a Library ask from an app they connected is refused `unknown_tool` and nothing explains why (rich-google2,
// 2026-09-21). The same is true of an assignment pinned to a definition that no longer validates.
//
// Once per session, when the portal opens on the person's OWN agent: read the assignment; when there is none, assign
// the estate's default for a person — the identical act onboarding performs, under the person's own session, written
// to their own vault, replaceable on Behaviour → Playbook. Behaviour, never authority: a playbook grants nothing.
// Best-effort and said: a registry that cannot be reached leaves the bare harness standing and a console line.
import type { AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import { assignDefaultArchetype, currentDefaultArchetype } from './default-archetype';
import type { ComposedAssignmentRecord } from './role-playbook';

// ONCE PER SESSION PER AGENT — but only once it has LANDED. The latch used to close before the attempt, so
// a single failure (the registry unreachable for a beat, a grant that could not be written yet, a page
// loaded while the agent was still deploying) left the person on the bare harness for the whole session
// with nothing but a console line, and every later load returned early without retrying. An agent whose
// playbook could not be set is exactly the one to try again for: `imbrichgoogle.me` reached the Explorer
// with no playbook at all and its agent refused `engagement.agent.invoke` as a tool it does not offer
// (2026-10-12). A settled agent still costs one read per session, which is what this latch is for.
const done = new Set<string>();
/** In flight right now — a second render must not start the same work, latch or no latch. */
const running = new Set<string>();
/** A new agent's first assignment, still being written by onboarding: waited for here, never made a second time. */
const beingBorn = new Map<string, Promise<boolean>>();
export function playbookBeingBorn(agent: string, assigned: Promise<boolean>): void {
  const key = agent.toLowerCase();
  beingBorn.set(key, assigned);
  void assigned.catch(() => false).then(() => { if (beingBorn.get(key) === assigned) beingBorn.delete(key); });
}

export async function ensurePlaybook(agent: string, token: string): Promise<void> {
  const key = agent.toLowerCase();
  if (done.has(key) || running.has(key)) return;
  running.add(key);
  // Settled = this agent needs nothing further this session: assigned and current, left as the person's own
  // choice, healed, or just now assigned. A refusal is NOT settled.
  const settle = () => { done.add(key); };
  try {
    if (await beingBorn.get(key)?.catch(() => false)) { settle(); return; }
    // Keep assignment tracking synchronous during onboarding. Fetch the validator
    // and reconciliation code alongside the first authenticated assignment read.
    const [r, { definitionDigest, validateAgentHarnessDefinition },
      { reconcileRolePacks, recomposePlaybook }] = await Promise.all([
      fetch('/connect/channels', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ action: 'archetypeAssignmentGet', communityId: key }) }),
      import('@agenticprimitives/capability-claims'), import('./role-playbook'),
    ]);
    const b = (await r.json().catch(() => ({}))) as { ok?: boolean; record?: { archetypeId?: string; definitionDigest?: string; definition?: AgentHarnessDefinitionV1; composedFrom?: ComposedAssignmentRecord['composedFrom'] } | null };
    if (!r.ok) { console.warn('[playbook] assignment could not be read; not assigning a default over an unknown'); return; }  // unsettled: retried next load
    // THE RUNTIME'S OWN RULE (harness `loadPlaybook`): an assignment stands only when its embedded definition hashes to
    // the pinned digest AND validates. One that does not is IGNORED there — the agent runs bare with a record that
    // looks assigned (a definition compiled by an older corpus, before a field became required). Judged here the same
    // way, so a stale assignment is replaced rather than trusted by its presence.
    const rec = b.ok ? b.record : null;
    let why: string | null = null;
    if (!rec?.archetypeId || !rec.definitionDigest || !rec.definition) why = 'no playbook';
    else if (definitionDigest(rec.definition) !== rec.definitionDigest) why = `its definition does not hash to the pinned digest (${rec.archetypeId})`;
    else { const v = validateAgentHarnessDefinition(rec.definition); if (!v.ok) why = `its definition no longer validates (${rec.archetypeId}: ${v.errors[0]})`; }
    // A COMPOSED PLAYBOOK (spec 427 §5.3) — a base plus the packs of roles the person chose to equip — is healed and
    // reconciled as a composition, never replaced by the bare default (which would silently drop every pack):
    //   · one that no longer hashes or validates is RECOMPOSED from the same parts;
    //   · a pack whose membership has ended, or whose role no longer offers it, is DROPPED (each organization
    //     answers for its own record; one that could not be asked decides nothing);
    //   · when its base is the estate's default and the default has moved on, it is recomposed onto the current one —
    //     the same rule as below, for the same reason: the person chose a role, not a version of the default.
    // Nothing is ever ADDED here. Adding a pack is the person's press, on Behaviour → Playbook.
    const composed = rec?.composedFrom;
    if (composed && rec?.archetypeId && rec.definitionDigest && rec.definition) {
      if (why) {
        const re = await recomposePlaybook({ agent: key, token, typeSlug: 'person', actor: key }).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
        if (!('error' in re)) settle();
        console.info('error' in re ? `[playbook] ${why}, and it could not be recomposed: ${re.error} — retried on the next load` : `[playbook] ${why} — recomposed from the same base and role packs`);
        return;
      }
      const { dropped } = await reconcileRolePacks({ agent: key, token, typeSlug: 'person', record: rec as ComposedAssignmentRecord });
      if (dropped.length) { settle(); console.info(`[playbook] dropped ${dropped.length} role pack(s) whose membership ended or whose role changed: ${dropped.map((p) => `${p.roleName} (${p.archetype})`).join(', ')}`); return; }
      const def = await currentDefaultArchetype('person');
      const baseIsDefault = composed.base.context === 'agentic-trust' && composed.base.archetype === 'person-steward';
      if (def && baseIsDefault && def.digest !== composed.base.digest) {
        const re = await recomposePlaybook({ agent: key, token, typeSlug: 'person', actor: key }).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
        if (!('error' in re)) settle();
        console.info('error' in re ? `[playbook] the default base has moved on but the playbook could not be recomposed: ${re.error} — retried on the next load` : '[playbook] the default base has moved on — recomposed onto it, keeping the role packs');
      } else settle();
      return;
    }
    // THE DEFAULT FOLLOWS THE CORPUS. An assignment is a digest-pinned SNAPSHOT of the definition as compiled when it was
    // made; a domain author attaching a new contract later (the Library reads, 2026-09-21) changes the corpus, not the
    // snapshot — so an agent assigned person-steward last month runs last month's person-steward and refuses this
    // month's capabilities as unknown tools. For the ESTATE'S DEFAULT archetype the current compiled definition is
    // what the person accepted (they chose nothing — the estate did), so it is moved forward here. An archetype the
    // person chose themselves is theirs: left as pinned, and said when it is behind.
    if (!why && rec?.archetypeId && rec.definitionDigest) {
      const current = await currentDefaultArchetype('person');
      if (current && current.archetypeId === rec.archetypeId && current.digest !== rec.definitionDigest) why = `the default playbook has moved on (${rec.archetypeId} ${rec.definitionDigest.slice(0, 10)}… → ${current.digest.slice(0, 10)}…)`;
      else if (current && current.archetypeId !== rec.archetypeId) { console.info(`[playbook] ${rec.archetypeId} is the person's own choice — left as pinned`); settle(); return; }
    }
    if (!why) { settle(); return; } // assigned and current — nothing to do
    const a = await assignDefaultArchetype(key, 'person', token);
    if (a.ok) settle();
    console.info(a.ok ? `[playbook] ${why} — assigned the estate's default (${a.archetypeId}); change it on Behaviour → Playbook` : `[playbook] ${why}, and the default could not be assigned: ${a.reason} — the bare harness stands; this is retried on the next load`);
  } catch (e) {
    console.warn('[playbook] self-heal skipped (retried on the next load):', e instanceof Error ? e.message : String(e));
  } finally {
    running.delete(key);
  }
}
