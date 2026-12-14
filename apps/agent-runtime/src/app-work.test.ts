import { takenInApp } from './endeavors.js';
import { describe, expect, it } from 'vitest';
import { APP_WORK_RESOURCE, handleAppWorkOp, type AppWorkDeps, type AppWorkDocV1 } from './app-work.js';
import { COORDINATION_INDEX_RESOURCE, COORDINATION_REQUESTS_RESOURCE, coordinationEventsResource, reduceEventLog } from './endeavors.js';

const ORG = '0x00000000000000000000000000000000000000a0', ASKER = '0x00000000000000000000000000000000000000b1';
const VET = '0x00000000000000000000000000000000000000c2', VET2 = '0x00000000000000000000000000000000000000d3', OUT = '0x00000000000000000000000000000000000000e4';
const ROLES: Record<string, string> = { [VET]: 'vetter', [VET2]: 'vetter', [OUT]: 'funder' };

function world() {
  const docs = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  const audits: string[] = [];
  const as = (who: string, client = 'saltexchange'): AppWorkDeps => ({
    principal: ORG, principalCaip: 'eip155:1:' + ORG, sessionSa: who, sessionCaip: 'eip155:1:' + who, client,
    readDoc: async <T,>(r: string, empty: T) => (docs.has(r) ? structuredClone(docs.get(r)) as T : empty),
    writeDoc: async (r, d) => { docs.set(r, structuredClone(d)); },
    serialize: <T,>(fn: () => Promise<T>) => { const p = chain.then(fn, fn); chain = p.catch(() => undefined); return p; },
    memberName: async () => null, isSteward: async () => false, memberRole: async () => ROLES[who] ?? null,
    verifySignature: async () => false, writeAudit: async (a) => { audits.push(a); }, putTopicBody: async () => undefined,
  });
  const call = async (who: string, op: string, body: Record<string, unknown> = {}, client?: string) => {
    const res = await handleAppWorkOp(as(who, client), op, body);
    // Preserve the JSON fields when adding the transport status to the test response.
    return Object.assign(await res.json() as Record<string, any>, { status: res.status });
  };
  return { docs, audits, call };
}
const vetting = { kind: 'registration-vetting', title: 'Vet First Responders', subject: { kind: 'registration', id: 'CO:20261310308', label: 'First Responders' },
  outcome: { statement: 'First Responders’ state registration is validated and listed.' },
  steps: [{ key: 'validate', label: 'Review the registration and decide', kind: 'validation', role: 'vetter', capability: 'saltexchange.registrations.validate' }] };

describe('work an organization governs for its app', () => {
  it('opens work as an adopted endeavor with the outcome, requested by the person, and opens it once', async () => {
    const w = world();
    const opened = await w.call(ASKER, 'work.open', vetting);
    expect(opened).toMatchObject({ status: 200, ok: true });
    const state = reduceEventLog(w.docs.get(coordinationEventsResource(opened.id)) as never);
    expect(state.endeavor).toMatchObject({ managingPrincipal: ORG, title: 'Vet First Responders' });
    expect(state.endeavor?.adoptedPlanRef).toBeTruthy();
    expect(state.outcome?.criteria[0]).toMatchObject({ kind: 'attestable', statement: vetting.outcome.statement });
    expect((w.docs.get(COORDINATION_REQUESTS_RESOURCE) as any).rows[0]).toMatchObject({ status: 'adopted', endeavorId: opened.id, request: { requester: ASKER } });
    expect((w.docs.get(COORDINATION_INDEX_RESOURCE) as any).endeavors[opened.id]).toBeTruthy();
    expect(await w.call(ASKER, 'work.open', vetting)).toMatchObject({ ok: true, existing: true, id: opened.id });
    expect(Object.keys((w.docs.get(APP_WORK_RESOURCE) as AppWorkDocV1).items)).toHaveLength(1);
  });

  it('shows the work to the person who asked and to the role that may take it, and to nobody else', async () => {
    const w = world();
    const { id } = await w.call(ASKER, 'work.open', vetting);
    expect((await w.call(ASKER, 'work.list')).items[0]).toMatchObject({ id, requested: true, steps: [{ key: 'validate', state: 'open', canTake: false }] });
    expect((await w.call(VET, 'work.list')).items[0]).toMatchObject({ id, requested: false, steps: [{ canTake: true }] });
    expect((await w.call(OUT, 'work.list')).items).toEqual([]);
    expect((await w.call(VET, 'work.list', {}, 'another-app')).items).toEqual([]);
  });

  it('lets a member with the role take, release and finish a step, and records the outcome as met', async () => {
    const w = world();
    const { id } = await w.call(ASKER, 'work.open', vetting);
    expect(await w.call(ASKER, 'work.take', { id, step: 'validate' })).toMatchObject({ status: 403, code: 'not_independent' });
    expect(await w.call(OUT, 'work.take', { id, step: 'validate' })).toMatchObject({ status: 403, code: 'role_required' });
    expect(await w.call(VET, 'work.take', { id, step: 'validate' })).toMatchObject({ ok: true, item: { steps: [{ state: 'held', mine: true }] } });
    expect(await w.call(VET2, 'work.take', { id, step: 'validate' })).toMatchObject({ status: 409, code: 'step_held' });
    expect(await w.call(VET2, 'work.finish', { id, step: 'validate', evidence: { id: 'SX-00009' } })).toMatchObject({ status: 409, code: 'step_not_held' });
    expect(await w.call(VET, 'work.release', { id, step: 'validate' })).toMatchObject({ ok: true });
    expect((await w.call(VET2, 'work.list')).items[0].steps[0]).toMatchObject({ state: 'open', canTake: true });
    expect(await w.call(VET2, 'work.take', { id, step: 'validate' })).toMatchObject({ ok: true });
    // The vetter who released may take it up again later: a withdrawn participation is not a bar.
    expect(await w.call(VET2, 'work.release', { id, step: 'validate' })).toMatchObject({ ok: true });
    expect(await w.call(VET, 'work.take', { id, step: 'validate' })).toMatchObject({ ok: true });
    expect(await w.call(VET, 'work.finish', { id, step: 'validate', evidence: {} })).toMatchObject({ status: 400 });
    const finished = await w.call(VET, 'work.finish', { id, step: 'validate', evidence: { id: 'SX-00009', note: 'Validated against the state record.' } });
    expect(finished).toMatchObject({ ok: true, item: { status: 'met', outcome: { evidence: 'urn:ap:receipt:app:saltexchange:SX-00009' }, steps: [{ state: 'done', doneBy: VET }] } });
    const state = reduceEventLog(w.docs.get(coordinationEventsResource(id)) as never);
    expect(state.endeavor?.lifecycle).toBe('satisfied');
    expect(state.satisfiedSteps['step_validate']).toMatchObject({ recordedBy: VET });
    expect(await w.call(VET, 'work.take', { id, step: 'validate' })).toMatchObject({ status: 409, code: 'work_closed' });
    // The person who asked still sees how it ended.
    expect((await w.call(ASKER, 'work.list')).items[0]).toMatchObject({ status: 'met' });
  });

  it('keeps the outcome open when the app says a finished step did not meet it, and closes on request', async () => {
    const w = world();
    const two = { ...vetting, steps: [...vetting.steps, { key: 'list', label: 'List the organization', kind: 'aggregation', role: 'vetter' }] };
    const { id } = await w.call(ASKER, 'work.open', two);
    await w.call(VET, 'work.take', { id, step: 'validate' });
    expect(await w.call(VET, 'work.finish', { id, step: 'validate', evidence: { id: 'SX-1' } })).toMatchObject({ ok: true, item: { status: 'open' } });
    expect(await w.call(OUT, 'work.close', { id })).toMatchObject({ status: 403 });
    expect(await w.call(ASKER, 'work.close', { id, reason: 'Withdrawn by the organization' })).toMatchObject({ ok: true, item: { status: 'closed' } });
    expect(await w.call(ASKER, 'work.open', two)).toMatchObject({ ok: true });
  });

  it('refuses work without an outcome, with a decision step, or that it does not hold', async () => {
    const w = world();
    expect(await w.call(ASKER, 'work.open', { ...vetting, outcome: {} })).toMatchObject({ status: 400 });
    expect(await w.call(ASKER, 'work.open', { ...vetting, steps: [{ key: 'd', label: 'Decide', kind: 'decision' }] })).toMatchObject({ status: 400 });
    const { id } = await w.call(ASKER, 'work.open', vetting);
    expect(await w.call(VET, 'work.take', { id, step: 'validate' }, 'another-app')).toMatchObject({ status: 404 });
  });
});

describe('takenInApp', () => {
  const doc = { items: { end_1: { client: 'saltexchange', steps: [{ stepId: 'step_validate', holder: { agent: '0xAA', at: '2026-12-10T10:00:00.000Z' } }, { stepId: 'step_other' }] } } };
  it('names the app when the person holds every allocated step through it', () => {
    expect(takenInApp(doc, 'end_1', '0xaa', ['step_validate'])).toEqual({ app: 'saltexchange', at: '2026-12-10T10:00:00.000Z' });
  });
  it('is null for another person, an unheld step, or work no app opened', () => {
    expect(takenInApp(doc, 'end_1', '0xbb', ['step_validate'])).toBeNull();
    expect(takenInApp(doc, 'end_1', '0xaa', ['step_validate', 'step_other'])).toBeNull();
    expect(takenInApp(doc, 'end_2', '0xaa', ['step_validate'])).toBeNull();
  });
});
