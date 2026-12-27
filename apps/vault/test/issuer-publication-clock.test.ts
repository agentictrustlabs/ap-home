import { describe, expect, it } from 'vitest';
import { createPublicationClock, tickInterval, type ClockStorage } from '../src/issuer-publication-clock.js';
import type { ScheduledPublicationReply } from '../src/issuer-scheduled-publication.js';

type Run = (words: string[]) => Promise<ScheduledPublicationReply>;
function world(tick: Run, everyMs?: number, more: { confirm?: Run; retryAfterMs?: number; retries?: number } = {}) {
  const kept = new Map<string, unknown>();
  const w = { time: 1_800_000_050_000, alarm: null as number | null, alarms: [] as number[], fail: false };
  const storage: ClockStorage = {
    get: async <T>(key: string) => kept.get(key) as T | undefined,
    put: async (key, value) => { if (w.fail) throw Error('storage'); kept.set(key, structuredClone(value)); },
    getAlarm: async () => w.alarm,
    setAlarm: async (at) => { w.alarm = at; w.alarms.push(at); },
  };
  return { w, kept, clock: createPublicationClock({ storage, now: () => w.time, tick, ...more, ...(everyMs === undefined ? {} : { everyMs }) }) };
}

describe('the issuer’s clock', () => {
  it('ticks every 120 seconds by default and refuses 180 seconds or more', () => {
    expect(tickInterval(undefined)).toBe(120_000);
    expect(tickInterval(60_000)).toBe(60_000);
    for (const bad of [180_000, 240_000, 300_000, 999, 0, -1, 1.5, 'soon']) expect(() => tickInterval(bad)).toThrow('publication_clock_invalid');
    expect(() => world(async () => ({ state: 'pending' }), 180_000)).toThrow('publication_clock_invalid');
  });

  it('ticks whether or not anything was issued, at fixed times, and arms the next alarm every run', async () => {
    let ticks = 0;
    // An issuer with an empty intake: the scheduled publication still runs and still answers.
    const { w, clock } = world(async () => { ticks++; return { state: 'observed', sequence: 1 }; });
    expect(await clock.ensure()).toBe(1_800_000_120_000);        // first use arms the next multiple of 120 s
    expect(await clock.ensure()).toBe(1_800_000_120_000);        // already armed: nothing moves
    expect(w.alarms).toEqual([1_800_000_120_000]);
    for (let i = 0; i < 3; i++) { w.time = w.alarm! + 40; await clock.alarm(); }
    expect(ticks).toBe(3);
    expect(w.alarms).toEqual([1_800_000_120_000, 1_800_000_240_000, 1_800_000_360_000, 1_800_000_480_000]);
    expect(w.alarms.every((at) => at % 120_000 === 0)).toBe(true);
  });

  it('arms the alarm again when a tick throws and when its status cannot be written', async () => {
    const { w, clock } = world(async () => { throw Error('town_no_verified_head'); });
    await clock.alarm();
    expect(w.alarm).toBe(1_800_000_120_000);
    expect(await clock.read()).toMatchObject({ ticks: 1, lastTick: { state: 'failed' }, lastError: 'town_no_verified_head', lastPublication: null, lastObservation: null });
    w.fail = true; w.time += 120_000;
    await expect(clock.alarm()).resolves.toBeUndefined();
    expect(w.alarm).toBe(1_800_000_240_000);
    // A clock whose alarm was lost (a wiped object, an alarm far in the past) starts again on the next use.
    w.alarm = null;
    expect(await clock.ensure()).toBe(1_800_000_240_000);
    w.alarm = 1_700_000_000_000;
    expect(await clock.ensure()).toBe(1_800_000_240_000);
  });

  it('runs one tick at a time: an alarm that arrives during a tick joins it', async () => {
    let running = 0, most = 0, ticks = 0;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const { clock } = world(async () => { ticks++; most = Math.max(most, ++running); await gate; running--; return { state: 'pending' }; });
    const both = Promise.all([clock.alarm(), clock.alarm(), clock.alarm()]);
    release();
    await both;
    expect({ ticks, most }).toEqual({ ticks: 1, most: 1 });
    await clock.alarm();
    expect(ticks).toBe(2);
  });

  it('reads back the last tick, the last publication, the last observation and one fixed word', async () => {
    const replies: (ScheduledPublicationReply | string[])[] = [
      { state: 'pending' }, { state: 'published', sequence: 2 }, { state: 'observed', sequence: 2 }, { state: 'observed', sequence: 2 }, { state: 'published', sequence: 3 },
    ];
    const said: string[][] = [['town_no_verified_head'], ['observer_clock_ahead', 'observer_witness_refused'], [], [], ['Not A Word', 'observer_no_readback']];
    let n = 0;
    const { w, clock } = world(async (words) => { words.push(...said[n]!); return replies[n++] as ScheduledPublicationReply; });
    expect(await clock.read()).toEqual({ everyMs: 120_000, nextTickAtMs: null, ticks: 0, lastTick: null, lastRetry: null, lastPublication: null, lastObservation: null, lastError: null,
      outcomes: { observed: 0, byRetry: 0, unconfirmed: 0 }, refusals: {} });
    const run = async () => { w.time += 120_000; await clock.alarm(); return clock.read(); };
    expect(await run()).toMatchObject({ lastTick: { state: 'pending' }, lastError: 'town_no_verified_head', lastPublication: null });
    // A witness dated after this clock has its own word: skew is told apart from an observer that did not answer.
    const published = await run();
    expect(published).toMatchObject({ lastTick: { state: 'published', sequence: 2 }, lastError: 'observer_clock_ahead', lastPublication: { sequence: 2 }, lastObservation: null });
    const observed = await run();
    expect(observed).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastError: null, lastObservation: { sequence: 2, atMs: w.time } });
    // The same reading again is a tick that changes nothing: the publication's time stays, the observation's renews.
    const again = await run();
    expect(again.lastPublication).toEqual(published.lastPublication);
    expect(again).toMatchObject({ ticks: 4, lastError: null, lastObservation: { sequence: 2, atMs: w.time }, nextTickAtMs: w.alarm });
    // A new head that is not observed yet: the earlier observation is still what the clock last confirmed.
    expect(await run()).toMatchObject({ lastPublication: { sequence: 3, atMs: w.time }, lastObservation: again.lastObservation, lastError: 'observer_no_readback' });
  });

  // Spec 466 L1. The world below starts a tick at its scheduled time and lets it take `tookMs`.
  function retrying(replies: { tick: (ScheduledPublicationReply | 'throw')[]; confirm: (ScheduledPublicationReply | 'throw')[] }, more: { retries?: number; retryAfterMs?: number } = {}) {
    const calls: string[] = [];
    let w!: ReturnType<typeof world>['w'];
    const run = (kind: 'tick' | 'confirm', tookMs: number): Run => async (words) => {
      calls.push(kind);
      w.time += tookMs;
      const reply = replies[kind].shift() ?? { state: 'observed', sequence: 2 };
      if (reply === 'throw') throw Error('tick_broke');
      if (reply.state !== 'observed') words.push(kind === 'tick' ? 'commons_head_moved' : 'observer_no_readback');
      return reply;
    };
    const made = world(run('tick', 40_000), undefined, { confirm: run('confirm', 20_000), ...more });
    w = made.w;
    /** Fire the armed alarm at its time. */
    const fire = async () => { w.time = Math.max(w.time, w.alarm!); await made.clock.alarm(); return made.clock.read(); };
    w.time = 1_800_000_120_000; w.alarm = w.time;
    return { ...made, calls, fire };
  }
  const published: ScheduledPublicationReply = { state: 'published', sequence: 2 }, observed: ScheduledPublicationReply = { state: 'observed', sequence: 2 };

  it('runs the confirmation again 12 s after a tick that ended published, and keeps the next tick on its time', async () => {
    const { w, calls, fire } = retrying({ tick: [published], confirm: [observed] });
    const tick = await fire();
    // The tick took 40 s and ended published: the alarm is the retry, 12 s later, not the next tick.
    expect(tick).toMatchObject({ lastTick: { state: 'published', startedAtMs: 1_800_000_120_000, atMs: 1_800_000_160_000 }, lastRetry: null,
      lastError: 'commons_head_moved', lastObservation: null, nextTickAtMs: 1_800_000_172_000, outcomes: { observed: 0, byRetry: 0, unconfirmed: 0 } });
    const retry = await fire();
    expect(calls).toEqual(['tick', 'confirm']);
    expect(retry).toMatchObject({ ticks: 1, lastTick: { state: 'published' }, lastRetry: { attempt: 1, state: 'observed', startedAtMs: 1_800_000_172_000, atMs: 1_800_000_192_000 },
      lastError: null, lastObservation: { sequence: 2, atMs: 1_800_000_192_000 }, nextTickAtMs: 1_800_000_240_000,
      outcomes: { observed: 0, byRetry: 1, unconfirmed: 0 }, refusals: { commons_head_moved: 1 } });
    // The next tick is a tick, at its fixed time.
    expect(await fire()).toMatchObject({ ticks: 2, lastTick: { state: 'observed', startedAtMs: 1_800_000_240_000 }, lastRetry: null, outcomes: { observed: 1, byRetry: 1, unconfirmed: 0 } });
    expect(calls).toEqual(['tick', 'confirm', 'tick']);
    expect(w.alarm).toBe(1_800_000_360_000);
  });

  it('tries at most twice, never into the next tick, and counts a tick nobody confirmed', async () => {
    const twice = retrying({ tick: [published, published], confirm: [published, published, published] });
    await twice.fire();                                   // tick ends +40 s
    expect((await twice.fire()).nextTickAtMs).toBe(1_800_000_204_000);   // retry 1 ran +52..+72 s; retry 2 at +84 s
    const last = await twice.fire();                      // retry 2 ran +84..+104 s: no third
    expect(twice.calls).toEqual(['tick', 'confirm', 'confirm']);
    expect(last).toMatchObject({ lastRetry: { attempt: 2, state: 'published' }, lastError: 'observer_no_readback', nextTickAtMs: 1_800_000_240_000,
      outcomes: { observed: 0, byRetry: 0, unconfirmed: 1 }, refusals: { commons_head_moved: 1, observer_no_readback: 2 } });
    // A retry that would start in the last 25 s before the next tick is not armed.
    const late = retrying({ tick: [published], confirm: [] });
    late.w.time += 45_000;                                // the tick starts late: it ends +85 s, a retry would start at +97 s
    expect(await late.fire()).toMatchObject({ nextTickAtMs: 1_800_000_240_000, outcomes: { unconfirmed: 1 } });
    expect(late.calls).toEqual(['tick']);
    // With no confirmation bound, or none allowed, nothing is run again.
    const none = retrying({ tick: [published], confirm: [] }, { retries: 0 });
    expect(await none.fire()).toMatchObject({ nextTickAtMs: 1_800_000_240_000, outcomes: { unconfirmed: 1 } });
    const unbound = world(async () => published);
    unbound.w.time = 1_800_000_120_000;
    await unbound.clock.alarm();
    expect(unbound.w.alarm).toBe(1_800_000_240_000);
    for (const bad of [{ retryAfterMs: 9_999 }, { retryAfterMs: 15_001 }, { retries: 4 }, { retries: -1 }, { retries: 1.5 }])
      expect(() => world(async () => published, undefined, bad)).toThrow('publication_clock_invalid');
  });

  it('retries a pending tick the same way, does not retry a tick that threw, and drops a retry that is overdue', async () => {
    const pending = retrying({ tick: [{ state: 'pending' }], confirm: [observed] });
    expect((await pending.fire()).nextTickAtMs).toBe(1_800_000_172_000);
    expect(await pending.fire()).toMatchObject({ lastRetry: { state: 'observed' }, lastError: null, outcomes: { byRetry: 1 } });
    const threw = retrying({ tick: ['throw'], confirm: [] });
    expect(await threw.fire()).toMatchObject({ lastTick: { state: 'failed' }, lastError: 'tick_broke', nextTickAtMs: 1_800_000_240_000, outcomes: { unconfirmed: 1 } });
    // A retry that throws ends the retries; the next tick is on time.
    const broke = retrying({ tick: [published], confirm: ['throw'] });
    await broke.fire();
    expect(await broke.fire()).toMatchObject({ lastRetry: { state: 'failed' }, lastError: 'tick_broke', nextTickAtMs: 1_800_000_240_000, outcomes: { unconfirmed: 1 } });
    // An armed retry whose alarm arrives at or after the next tick's time: the tick runs, and the open tick is counted.
    const overdue = retrying({ tick: [published, observed], confirm: [] });
    await overdue.fire();
    overdue.w.time = 1_800_000_240_000;
    expect(await overdue.fire()).toMatchObject({ ticks: 2, lastTick: { state: 'observed' }, lastRetry: null, outcomes: { observed: 1, unconfirmed: 1 } });
    expect(overdue.calls).toEqual(['tick', 'tick']);
  });

  it('asks about an act that only awaits the chain more often than twice, and still never into the next tick (spec 466 L12)', async () => {
    const flying: ScheduledPublicationReply = { state: 'pending', inFlight: true };
    // The tick took 40 s; each ask takes 20 s and is armed 12 s after the last. Three fit before the 25 s margin.
    const act = retrying({ tick: [flying, observed], confirm: [flying, flying, flying, flying] });
    expect((await act.fire()).nextTickAtMs).toBe(1_800_000_172_000);
    expect(await act.fire()).toMatchObject({ lastRetry: { attempt: 1, state: 'pending' }, nextTickAtMs: 1_800_000_204_000 });
    // 204 + 20 + 12 = 236 s is inside the margin before the tick at 240 s: the act is the tick's work now.
    expect(await act.fire()).toMatchObject({ lastRetry: { attempt: 2, state: 'pending' }, nextTickAtMs: 1_800_000_240_000, outcomes: { unconfirmed: 1 } });
    expect(act.calls).toEqual(['tick', 'confirm', 'confirm']);
    // With short runs there are more asks than a tick that is merely unconfirmed ever gets.
    const short = world(async () => flying, undefined, { confirm: async () => flying });
    short.w.time = 1_800_000_120_000; short.w.alarm = short.w.time;
    for (let i = 0; i < 12; i++) { short.w.time = Math.max(short.w.time, short.w.alarm!); await short.clock.alarm(); if (short.w.alarm === 1_800_000_240_000) break; }
    // Instant runs 12 s apart from 120 s: asks at 132 … 204, 216 is past the margin (215). Seven asks, then the tick.
    expect((await short.clock.read()).lastRetry).toMatchObject({ attempt: 7 });
    // A tick that is merely pending, with no act in flight, keeps the limit of two.
    const plain = world(async () => ({ state: 'pending' }), undefined, { confirm: async () => ({ state: 'pending' }) });
    plain.w.time = 1_800_000_120_000; plain.w.alarm = plain.w.time;
    for (let i = 0; i < 12; i++) { plain.w.time = Math.max(plain.w.time, plain.w.alarm!); await plain.clock.alarm(); if (plain.w.alarm === 1_800_000_240_000) break; }
    expect((await plain.clock.read()).lastRetry).toMatchObject({ attempt: 2 });
  });

  it('reads a status written before the retry existed', async () => {
    const { kept, clock } = world(async () => observed);
    kept.set('clock', { ticks: 7, lastTick: { atMs: 1, state: 'observed', sequence: 2 }, lastPublication: null, lastObservation: { atMs: 1, sequence: 2 }, lastError: null });
    expect(await clock.read()).toMatchObject({ ticks: 7, lastRetry: null, outcomes: { observed: 0, byRetry: 0, unconfirmed: 0 }, refusals: {} });
    await clock.alarm();
    expect(await clock.read()).toMatchObject({ ticks: 8, outcomes: { observed: 1 } });
  });

  it('an urgent change is followed by a whole tick now, and one asked for during a run by a run after it', async () => {
    const runs: string[] = [];
    let during: (() => Promise<void>) | null = null;
    const { w, clock } = world(async () => { runs.push('tick'); const d = during; during = null; await d?.(); return { state: 'published', sequence: 2 }; }, undefined,
      { confirm: async () => { runs.push('confirm'); return { state: 'observed', sequence: 2 }; } });
    await clock.alarm();                                   // unconfirmed: its confirmation is armed
    await clock.soon();
    expect(w.alarm).toBe(w.time);
    during = () => clock.soon();
    await clock.alarm();
    expect(runs).toEqual(['tick', 'tick']);                // the change's own tick, not the earlier tick's confirmation
    expect(w.alarm).toBe(w.time);                          // asked again while it ran
    await clock.alarm();
    expect(runs).toEqual(['tick', 'tick', 'tick']);
    expect(w.alarm).toBeGreaterThan(w.time);               // and then the clock's own times again
    w.time = w.alarm!;
    await clock.alarm();
    expect(runs.at(-1)).toBe('confirm');
  });
});
