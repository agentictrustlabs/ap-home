import { describe, expect, it } from 'vitest';
import { createPublicationClock, tickInterval, type ClockStorage } from '../src/issuer-publication-clock.js';
import type { ScheduledPublicationReply } from '../src/issuer-scheduled-publication.js';

function world(tick: (words: string[]) => Promise<ScheduledPublicationReply>, everyMs?: number) {
  const kept = new Map<string, unknown>();
  const w = { time: 1_800_000_050_000, alarm: null as number | null, alarms: [] as number[], fail: false };
  const storage: ClockStorage = {
    get: async <T>(key: string) => kept.get(key) as T | undefined,
    put: async (key, value) => { if (w.fail) throw Error('storage'); kept.set(key, structuredClone(value)); },
    getAlarm: async () => w.alarm,
    setAlarm: async (at) => { w.alarm = at; w.alarms.push(at); },
  };
  return { w, kept, clock: createPublicationClock({ storage, now: () => w.time, tick, ...(everyMs === undefined ? {} : { everyMs }) }) };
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
    expect(await clock.read()).toEqual({ everyMs: 120_000, nextTickAtMs: null, ticks: 0, lastTick: null, lastPublication: null, lastObservation: null, lastError: null });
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
});
