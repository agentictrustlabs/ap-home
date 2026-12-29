// WORK AN ORGANIZATION GOVERNS FOR ITS APP — `work.*`.
//
// An organization's registered app (Salt Exchange for its workspace) runs workflows between several people: someone
// asks, someone with a role picks a step up, and the app's own record says when the desired outcome is met. The app
// should carry none of that bookkeeping. It says three things: "this needs doing, and this is the outcome", "show this
// person their work", and "this person took / released / finished a step". Everything else is the organization's.
//
// NOTHING NEW IS INVENTED HERE. Every act is a spec-332 coordination command validated by the same reducer and
// appended to the same event log as `endeavor.*`, so the work appears on Home's Work page and in the organization's
// record like any other endeavor:
//   open    → SubmitEndeavorRequest (the person) · AdoptEndeavor · ProposePlan · AdoptPlan (the organization)
//   take    → InviteParticipant (organization) · AcceptParticipation · ProposeContribution (the person) ·
//             AllocateContribution (organization)
//   release → WithdrawParticipation (the person)
//   finish  → RecordStepSatisfied (the person, with the app's receipt as evidence) · SatisfyEndeavor (organization)
//             when the outcome is met
//   close   → AbandonEndeavor (organization)
//
// WHO GOVERNS. The organization acts as the managing principal of its own endeavors (spec 382): it adopts what its
// app opens and allocates the step a member with the step's role takes. No steward clicks, because nothing here is
// authority: an invitation or an allocation grants no capability (spec 332 §9 rule 1), and the door admits only the
// app registered for this exact work operation on this governor (`workspace-playbook-readers.json`),
// acting for a person it signed in. Role and playbook reads carry no work permissions.
// No commitment is signed: the step is the organization's assignment, taken up by the person's own act in the app.
//
// THE PROJECTION. `coordination.endeavor:app-work` lists what the app opened: the subject each item is about, its
// outcome, and who holds which step. It is a read model for `work.list` (one vault read), never trusted for a
// mutation: every command is validated against the state re-reduced from the endeavor's own log.
import type { Address } from '@agenticprimitives/types';
import {
  applyCoordinationEvent,
  initialCoordinationState,
  makeAllocationId,
  makeCoordinationPlanId,
  makeEndeavorId,
  makeEndeavorRequestId,
  makeParticipationId,
  makeProposalId,
  validateCoordinationCommand,
  type CoordinationCommandV1,
  type CoordinationEventV1,
  type CoordinationStateV1,
  type PlanStepId,
  type PlanStepV1,
} from '@agenticprimitives/coordination';
import {
  COORDINATION_INDEX_RESOURCE,
  COORDINATION_REQUESTS_RESOURCE,
  admitRequestRow,
  commandRejectStatus,
  coordinationEventsResource,
  coordinationStateResource,
  indexEntryFromState,
  reduceEventLog,
  stampIssuedAt,
  type CoordinationIndexDocV1,
  type CoordinationRequestRowV1,
  type CoordinationRequestsDocV1,
  type EndeavorOpDeps,
  APP_WORK_RESOURCE,
} from './endeavors.js';

export { APP_WORK_RESOURCE };
export const APP_WORK_OPS: ReadonlySet<string> = new Set(['work.open', 'work.list', 'work.take', 'work.release', 'work.finish', 'work.close']);

/** Items kept after they close; open items are never dropped. */
const CLOSED_KEPT = 400;
const STEP_KINDS = new Set(['contribution', 'interaction', 'validation', 'aggregation']);

export interface AppWorkStepV1 {
  key: string;
  stepId: string;
  label: string;
  kind: string;
  /** The organization role that may take the step. Absent ⇒ any signed-in person the app names. */
  role?: string;
  /** The app's capability whose receipt completes the step. Display only: the app reports the receipt. */
  capability?: string;
  holder?: { agent: string; at: string; participationId: string };
  done?: { by: string; at: string; evidence: string; note?: string };
}
export interface AppWorkItemV1 {
  id: string;
  client: string;
  kind: string;
  title: string;
  subject: { kind: string; id: string; label: string };
  outcome: { statement: string; metAt?: string; evidence?: string };
  status: 'open' | 'met' | 'closed';
  requester: string;
  /** The requester may not take a step of their own request. */
  independent: boolean;
  openedAt: string;
  updatedAt: string;
  closedReason?: string;
  steps: AppWorkStepV1[];
}
export interface AppWorkDocV1 { version: 1; items: Record<string, AppWorkItemV1> }

export interface AppWorkDeps extends EndeavorOpDeps {
  /** The registered app that called (its OIDC client id). */
  client: string;
  /** The caller's role in this organization, or null when they hold none. */
  memberRole(): Promise<string | null>;
}

const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
const words = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const slug = (v: unknown): string => words(v, 60).toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '');
const emptyDoc = (): AppWorkDocV1 => ({ version: 1, items: {} });

/** The steps an app declares for a kind of work: at least one, at most eight, none a decision step. */
export function parseAppSteps(raw: unknown): AppWorkStepV1[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) return null;
  const steps: AppWorkStepV1[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const o = (r ?? {}) as Record<string, unknown>;
    const key = slug(o.key), label = words(o.label, 160), kind = words(o.kind, 20) || 'contribution';
    if (!key || !label || seen.has(key) || !STEP_KINDS.has(kind)) return null;
    seen.add(key);
    steps.push({ key, stepId: `step_${key}`, label, kind, ...(slug(o.role) ? { role: slug(o.role) } : {}), ...(words(o.capability, 120) ? { capability: words(o.capability, 120) } : {}) });
  }
  return steps;
}

/** What one person may see of an item, and do to it. Pure. */
export function viewOf(item: AppWorkItemV1, viewer: string, role: string | null) {
  const requested = item.requester === viewer;
  const steps = item.steps.map((s) => {
    const mine = s.holder?.agent === viewer;
    const open = item.status === 'open' && !s.done && !s.holder;
    const canTake = open && (!s.role || s.role === role) && !(item.independent && requested);
    return { key: s.key, label: s.label, kind: s.kind, ...(s.role ? { role: s.role } : {}), ...(s.capability ? { capability: s.capability } : {}),
      state: s.done ? 'done' : s.holder ? 'held' : 'open', mine, canTake,
      ...(s.holder ? { holder: s.holder.agent, heldAt: s.holder.at } : {}),
      ...(s.done ? { doneBy: s.done.by, doneAt: s.done.at, evidence: s.done.evidence, ...(s.done.note ? { note: s.done.note } : {}) } : {}) };
  });
  const holds = steps.some((s) => s.mine), took = item.steps.some((s) => s.done?.by === viewer);
  const visible = requested || holds || took || steps.some((s) => s.canTake);
  return visible ? { id: item.id, kind: item.kind, title: item.title, subject: item.subject, outcome: item.outcome, status: item.status,
    requester: item.requester, requested, openedAt: item.openedAt, updatedAt: item.updatedAt,
    ...(item.closedReason ? { closedReason: item.closedReason } : {}), steps } : null;
}

/** Validate commands in order against `state`, returning the events and the state they leave. */
function run(state: CoordinationStateV1, commands: CoordinationCommandV1[]): { ok: true; events: CoordinationEventV1[]; state: CoordinationStateV1 } | { ok: false; reason: string } {
  let next = state;
  const events: CoordinationEventV1[] = [];
  for (const c of commands) {
    const r = validateCoordinationCommand(next, stampIssuedAt(c));
    if (!r.ok) return { ok: false, reason: r.reason };
    for (const e of r.events) { next = applyCoordinationEvent(next, e); events.push(e); }
  }
  return { ok: true, events, state: next };
}

/** Persist an endeavor's appended events with its projections, then the app's own list. Inside `serialize`. */
async function persist(deps: AppWorkDeps, action: string, endeavorId: string, log: CoordinationEventV1[], events: CoordinationEventV1[], state: CoordinationStateV1, doc: AppWorkDocV1): Promise<void> {
  const now = new Date().toISOString();
  await deps.writeAudit(`interactions.${action}`, { type: 'endeavor', id: endeavorId }, now);
  // The log is the record; it is written first and alone. The projections follow together.
  await deps.writeDoc(coordinationEventsResource(endeavorId), [...log, ...events]);
  const entry = indexEntryFromState(state, now);
  await Promise.all([
    deps.writeDoc(coordinationStateResource(endeavorId), state),
    deps.writeDoc(APP_WORK_RESOURCE, doc),
    entry ? deps.readDoc<CoordinationIndexDocV1>(COORDINATION_INDEX_RESOURCE, { version: 1, endeavors: {} }).then((index) => {
      index.endeavors[endeavorId] = entry;
      return deps.writeDoc(COORDINATION_INDEX_RESOURCE, index);
    }) : Promise.resolve(),
  ]);
  try { deps.onCommitted?.(endeavorId, events, state); } catch (e) { console.warn('[app-work] onCommitted threw:', e instanceof Error ? e.message : String(e)); }
}

function prune(doc: AppWorkDocV1): void {
  const closed = Object.values(doc.items).filter((i) => i.status !== 'open').sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const old of closed.slice(0, Math.max(0, closed.length - CLOSED_KEPT))) delete doc.items[old.id];
}

export async function handleAppWorkOp(deps: AppWorkDeps, op: string, body: Record<string, unknown>): Promise<Response> {
  const viewer = deps.sessionSa.toLowerCase() as Address;
  const principal = deps.principal.toLowerCase() as Address;
  const client = deps.client;

  if (op === 'work.list') {
    const [doc, role] = await Promise.all([deps.readDoc<AppWorkDocV1>(APP_WORK_RESOURCE, emptyDoc()), deps.memberRole()]);
    const items = Object.values(doc.items).filter((i) => i.client === client).map((i) => viewOf(i, viewer, role)).filter(Boolean)
      .sort((a, b) => String(b!.updatedAt).localeCompare(String(a!.updatedAt)));
    return json({ ok: true, you: viewer, role, organization: principal, items });
  }

  if (op === 'work.open') {
    const kind = slug(body.kind), title = words(body.title, 160);
    const s = (body.subject ?? {}) as Record<string, unknown>;
    const subject = { kind: slug(s.kind), id: words(s.id, 200), label: words(s.label, 160) };
    const statement = words((body.outcome as Record<string, unknown> | undefined)?.statement, 400);
    const steps = parseAppSteps(body.steps);
    if (!kind || !title || !subject.kind || !subject.id) return json({ error: 'kind, title and subject { kind, id } are required' }, 400);
    if (!statement) return json({ error: 'outcome { statement } is required: the result this work is for' }, 400);
    if (!steps) return json({ error: 'steps must be 1–8 of { key, label, kind?, role?, capability? }; a decision step is not offered here' }, 400);
    return deps.serialize(async () => {
      const doc = await deps.readDoc<AppWorkDocV1>(APP_WORK_RESOURCE, emptyDoc());
      // One open item per subject and kind: opening it again answers the one that is open.
      const existing = Object.values(doc.items).find((i) => i.client === client && i.kind === kind && i.status === 'open' && i.subject.kind === subject.kind && i.subject.id === subject.id);
      if (existing) return json({ ok: true, existing: true, id: existing.id });
      const requests = await deps.readDoc<CoordinationRequestsDocV1>(COORDINATION_REQUESTS_RESOURCE, { version: 1, rows: [] });
      const now = new Date().toISOString();
      const requestId = makeEndeavorRequestId(crypto.randomUUID()), endeavorId = makeEndeavorId(crypto.randomUUID()), planId = makeCoordinationPlanId(crypto.randomUUID());
      const planSteps: PlanStepV1[] = steps.map((st) => ({ stepId: st.stepId as PlanStepId, kind: st.kind as PlanStepV1['kind'], description: st.label }));
      const opened = run(initialCoordinationState(), [
        { kind: 'SubmitEndeavorRequest', actor: viewer, issuedAt: now, requestId, targetPrincipal: principal, goal: title, entryPoint: 'home-request',
          intakeContext: [{ kind: `${client}.${subject.kind}`, id: subject.id }] },
        { kind: 'AdoptEndeavor', actor: principal, issuedAt: now, requestId, endeavorId, situationId: `sit_${crypto.randomUUID()}`, title,
          outcome: { outcomeId: `out_${crypto.randomUUID()}`, criteria: [{ criterionId: `crit_${crypto.randomUUID()}`, kind: 'attestable', statement }] },
          initialParticipations: [{ participationId: makeParticipationId(crypto.randomUUID()), participant: principal, role: 'coordinator' }] },
        { kind: 'ProposePlan', actor: principal, issuedAt: now, endeavorId, planId, revision: 1, steps: planSteps,
          edges: planSteps.slice(1).map((st, i) => ({ from: planSteps[i]!.stepId, to: st.stepId, kind: 'precedes' as const })), milestones: [] },
      ] as CoordinationCommandV1[]);
      if (!opened.ok) return json({ error: opened.reason }, commandRejectStatus(opened.reason));
      const proposed = opened.events.find((e) => e.kind === 'PlanProposed') as { contentHash?: string } | undefined;
      if (!proposed?.contentHash) return json({ error: 'the plan was not recorded' }, 500);
      const adopted = run(opened.state, [{ kind: 'AdoptPlan', actor: principal, issuedAt: now, endeavorId, planRef: { planId, revision: 1, hash: proposed.contentHash } } as CoordinationCommandV1]);
      if (!adopted.ok) return json({ error: adopted.reason }, commandRejectStatus(adopted.reason));
      const events = [...opened.events, ...adopted.events];
      const submit = events[0] as CoordinationRequestRowV1['event'];
      const row: CoordinationRequestRowV1 = { request: submit.request, event: submit, status: 'adopted', endeavorId, decidedAt: now };
      const rows = admitRequestRow(requests.rows, row, viewer);
      if (!rows) return json({ error: 'this person already has too many requests waiting at this organization' }, 429);
      requests.rows = rows;
      doc.items[endeavorId] = { id: endeavorId, client, kind, title, subject, outcome: { statement }, status: 'open', requester: viewer,
        independent: body.independent !== false, openedAt: now, updatedAt: now, steps };
      prune(doc);
      await persist(deps, 'work.open', endeavorId, [], events, adopted.state, doc);
      await deps.writeDoc(COORDINATION_REQUESTS_RESOURCE, requests);
      return json({ ok: true, id: endeavorId });
    });
  }

  const id = String(body.id ?? '');
  if (!id.startsWith('end_')) return json({ error: 'id required' }, 400);

  return deps.serialize(async () => {
    const doc = await deps.readDoc<AppWorkDocV1>(APP_WORK_RESOURCE, emptyDoc());
    const item = doc.items[id];
    if (!item || item.client !== client) return json({ error: 'This work is not here.', code: 'unknown_work' }, 404);
    if (item.status !== 'open') return json({ error: 'This work is already closed.', code: 'work_closed' }, 409);
    const log = await deps.readDoc<CoordinationEventV1[]>(coordinationEventsResource(id), []);
    if (log.length === 0) return json({ error: 'This work has no record.', code: 'unknown_work' }, 404);
    const state = reduceEventLog(log);
    const planRef = state.endeavor?.adoptedPlanRef;
    if (!planRef) return json({ error: 'This work has no adopted plan.' }, 409);
    const now = new Date().toISOString();
    const done = async (action: string, r: ReturnType<typeof run>) => {
      if (!r.ok) return json({ error: r.reason }, commandRejectStatus(r.reason));
      item.updatedAt = now;
      prune(doc);
      await persist(deps, action, id, log, r.events, r.state, doc);
      return json({ ok: true, item: viewOf(item, viewer, await deps.memberRole()) });
    };

    if (op === 'work.close') {
      if (item.requester !== viewer && !item.steps.some((s) => s.holder?.agent === viewer)) return json({ error: 'Only the person who asked, or someone holding a step, may close this.', code: 'not_yours' }, 403);
      const reason = words(body.reason, 300) || 'closed';
      const r = run(state, [{ kind: 'AbandonEndeavor', actor: principal, issuedAt: now, endeavorId: id, reason } as CoordinationCommandV1]);
      if (r.ok) { item.status = 'closed'; item.closedReason = reason; }
      return done('work.close', r);
    }

    const step = item.steps.find((s) => s.key === slug(body.step));
    if (!step) return json({ error: 'step required: one of ' + item.steps.map((s) => s.key).join(', ') }, 400);

    if (op === 'work.take') {
      if (step.done) return json({ error: 'This step is already done.', code: 'step_done' }, 409);
      if (step.holder) return json({ error: step.holder.agent === viewer ? 'You already hold this step.' : 'Someone else has taken this step.', code: 'step_held' }, 409);
      if (item.independent && item.requester === viewer) return json({ error: 'You asked for this work, so someone else has to take it.', code: 'not_independent' }, 403);
      if (step.role && (await deps.memberRole()) !== step.role) return json({ error: `This step is for a ${step.role} of this organization.`, code: 'role_required' }, 403);
      const mine = Object.values(state.participations).filter((p) => p.participant === viewer);
      const active = mine.find((p) => p.status === 'active'), invited = mine.find((p) => p.status === 'invited');
      const participationId = active?.participationId ?? invited?.participationId ?? makeParticipationId(crypto.randomUUID());
      const proposalId = makeProposalId(crypto.randomUUID());
      const r = run(state, [
        ...(active || invited ? [] : [{ kind: 'InviteParticipant', actor: principal, issuedAt: now, endeavorId: id, participationId, participant: viewer, role: step.kind === 'validation' ? 'validator' : 'contributor' }]),
        ...(active ? [] : [{ kind: 'AcceptParticipation', actor: viewer, issuedAt: now, endeavorId: id, participationId }]),
        { kind: 'ProposeContribution', actor: viewer, issuedAt: now, endeavorId: id, proposalId, planRef, steps: [step.stepId] },
        { kind: 'AllocateContribution', actor: principal, issuedAt: now, endeavorId: id, allocationId: makeAllocationId(crypto.randomUUID()), proposalRef: proposalId, participant: viewer, steps: [step.stepId] },
      ] as CoordinationCommandV1[]);
      if (r.ok) step.holder = { agent: viewer, at: now, participationId };
      return done('work.take', r);
    }

    if (step.holder?.agent !== viewer) return json({ error: 'Take this step before you change it.', code: 'step_not_held' }, 409);

    if (op === 'work.release') {
      const holdsAnother = item.steps.some((s) => s !== step && s.holder?.agent === viewer && !s.done);
      // The participation ends with the person's last open step; while they hold another, only this step is handed back.
      const r = holdsAnother ? run(state, []) : run(state, [{ kind: 'WithdrawParticipation', actor: viewer, issuedAt: now, endeavorId: id, participationId: step.holder.participationId } as CoordinationCommandV1]);
      if (r.ok) delete step.holder;
      return done('work.release', r);
    }

    if (op === 'work.finish') {
      const e = (body.evidence ?? {}) as Record<string, unknown>;
      const receipt = words(e.id, 160).replace(/[^A-Za-z0-9._:-]+/g, '-'), note = words(e.note, 600);
      if (!receipt) return json({ error: 'evidence { id } is required: the app’s own record that the step was done' }, 400);
      const evidence = `urn:ap:receipt:app:${client}:${receipt}`;
      const remaining = item.steps.filter((s) => s !== step && !s.done).length;
      const met = body.outcomeMet === true || (body.outcomeMet !== false && remaining === 0);
      const r = run(state, [
        { kind: 'RecordStepSatisfied', actor: viewer, issuedAt: now, endeavorId: id, stepId: step.stepId,
          evidenceRefs: [{ kind: 'resource', iri: evidence }, ...(note ? [{ kind: 'resource', iri: `urn:ap:evidence:${encodeURIComponent(note)}` }] : [])] },
        ...(met ? [{ kind: 'SatisfyEndeavor', actor: principal, issuedAt: now, endeavorId: id,
          outcomeValidationRef: { kind: 'resource', iri: `urn:ap:outcome:${encodeURIComponent(item.outcome.statement)}:${encodeURIComponent(evidence)}` } }] : []),
      ] as CoordinationCommandV1[]);
      if (r.ok) {
        step.done = { by: viewer, at: now, evidence, ...(note ? { note } : {}) };
        if (met) { item.status = 'met'; item.outcome.metAt = now; item.outcome.evidence = evidence; }
      }
      return done('work.finish', r);
    }
    return json({ error: 'unknown work operation' }, 400);
  });
}
