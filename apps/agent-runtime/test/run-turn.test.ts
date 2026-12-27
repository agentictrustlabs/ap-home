// One turn of a run, held on disk while it acts (`src/run-turn.ts`): the cases the Worker-level test does not reach.
import { describe, expect, it } from 'vitest';
import type { RunStore, UnsettledRunV1 } from '@agenticprimitives/service-host';
import { RunTurn, SUPERSEDED_WORDS, STILL_WORKING_WORDS, intentOfTurn, type TurnRowV1 } from '../src/run-turn.js';
import { runAccess } from '../src/endeavor-authority-steps.js';
import { waitingItems } from '../src/waiting-on-me.js';

const ME = `0x${'a1'.repeat(20)}`, AGENT = `0x${'b2'.repeat(20)}`;
const row = { runRef: 'r1', addressee: AGENT, asker: ME, message: 'pay', intent: { goal: 'pay' }, presented: [], supplied: [] } as unknown as TurnRowV1;
const at = { plan: { steps: [] }, receipts: [], steps: [] } as never;
type Saved = { inFlight?: true; generation?: number; executed?: { interrupted?: true }; awaiting?: unknown };
function store(answers: Array<UnsettledRunV1[] | null>) {
  const saved: Saved[] = []; let starts = 0;
  const s = { start: async (r: Saved) => { const u = answers[Math.min(starts++, answers.length - 1)]; if (u) return { started: false, unsettled: u }; saved.push(r); return { started: true }; }, save: async (r: Saved) => { saved.push(r); }, finish: async () => undefined } as unknown as RunStore;
  return { s, saved, starts: () => starts };
}
const busy = (over: Partial<UnsettledRunV1> = {}): UnsettledRunV1 => ({ runRef: 'r0', message: 'save my phone', updatedAt: Date.now(), inFlight: true, ...over });
const open = async (o: Parameters<typeof RunTurn.open>[0]) => { const t = await RunTurn.open(o); if ('refused' in t) throw new Error(t.refused); return t; };

describe('a turn', () => {
  it('that only reads writes nothing', async () => {
    const st = store([null]);
    const t = await open({ store: st.s, stored: null, row });
    expect(t.held).toBe(false);
    await t.release();
    expect(st.saved).toEqual([]);
  });
  it('waits a moment for the same person\'s other save to end, and not under a mandate', async () => {
    const st = store([[busy()], [busy()], null]);
    let slept = 0;
    const t = await open({ store: st.s, stored: null, row, sleep: async () => { slept++; } });
    await t.keepRun(at);
    expect(slept).toBe(2);
    expect(t.held).toBe(true);
    const paid = store([[busy()], null]);
    const p = await open({ store: paid.s, stored: null, row: { ...row, presented: [{}] } as never, sleep: async () => { slept++; } });
    await expect(p.keepRun(at)).rejects.toThrow();
    expect(p.unsettled).toMatchObject([{ runRef: 'r0' }]);
    expect([slept, paid.starts(), p.held]).toEqual([2, 1, false]);
  });
  it('does not wait for one that has gone silent or that waits for her', async () => {
    for (const u of [busy({ updatedAt: Date.now() - 60_000 }), { runRef: 'r0', message: 'x', updatedAt: Date.now() }]) {
      const t = await open({ store: store([[u]]).s, stored: null, row, sleep: async () => { throw new Error('waited'); } });
      await expect(t.keepRun(at)).rejects.toThrow('not settled');
    }
  });
  it('that throws after it was stored leaves the run unsettled and free to be continued at once', async () => {
    const st = store([null]);
    const t = await open({ store: st.s, stored: null, row });
    await t.keepRun(at);
    await t.release();
    expect(st.saved.map((r) => [r.inFlight, r.generation, r.executed?.interrupted])).toEqual([[true, 1, undefined], [undefined, 2, true]]);
  });
  it('is not taken over while its run may still be working, unless whoever continues it knows it is over', async () => {
    const stored = { ...row, inFlight: true, generation: 3, updatedAt: Date.now(), createdAt: 1, executed: { plan: { steps: [] } } } as never;
    expect(await RunTurn.open({ store: store([null]).s, stored, row })).toEqual({ refused: STILL_WORKING_WORDS });
    const st = store([null]);
    const t = await open({ store: st.s, stored, row, lastTurnIsOver: true });
    expect([t.interrupted, st.saved[0]?.generation, st.starts()]).toEqual([true, 4, 0]);
  });
  it('that lost the claim to another turn runs nothing', async () => {
    const s = { start: async () => { throw new Error('run r1 was advanced or finished by another turn'); } } as unknown as RunStore;
    expect(await RunTurn.open({ store: s, stored: { ...row, generation: 1, updatedAt: 1, createdAt: 1 } as never, row })).toEqual({ refused: SUPERSEDED_WORDS });
  });
  it('continues an unsettled run under the intent it acted under', () => {
    const rebuilt = { goal: 'pay', context: { tz: 'other' } };
    expect(intentOfTurn({ ...row, inFlight: true } as never, rebuilt)).toBe((row as { intent: unknown }).intent);
    expect(intentOfTurn({ ...row } as never, rebuilt)).toBe(rebuilt);
  });
});

describe("a routine's run that stopped part way", () => {
  const dead = { ...row, asker: AGENT, openToStewards: true, supplied: [{ stepRef: 's0' }], inFlight: true, updatedAt: Date.now() - 600_000, expiresAt: 1 } as never;
  it('is open to whoever answers for the agent, answered or not, and to nobody else', async () => {
    expect(await runAccess(ME as never, async (p) => p === AGENT)(dead)).toBe(true);
    expect(await runAccess(ME as never, async () => false)(dead)).toBe(false);
  });
  it('is on the list of what waits, though its window has passed; one still working is not', () => {
    expect(waitingItems(AGENT, [dead], [] as never)).toMatchObject([{ kind: 'unsettled', title: 'pay' }]);
    expect(waitingItems(AGENT, [{ ...(dead as object), updatedAt: Date.now() } as never], [] as never)).toEqual([]);
  });
});
