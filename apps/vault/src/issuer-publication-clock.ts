// THE ISSUER'S CLOCK (Ring 0 spec 465 §6.2.0: "the head is committed on a schedule"; §6.2.3: a Durable Object).
//
// It calls the scheduled publication's `tick()` at fixed times, whether or not anything was issued or revoked, so the
// chain and the public documents show a clock and never the moment a credential was created. This file is the
// clock's logic over a small storage port; the Durable Object that holds the alarm is in estate-issuer-worker.ts.
//
//   everyMs    how often `tick()` runs. Default 120 s; 180 s or more is refused. The independent observer keeps one
//              reading for less than one default period (110 s), so every tick confirms a new reading, and a witness
//              is valid for 300 s from its reading: consecutive readings overlap by about 130 s, and one tick that
//              confirms nothing delays no delivery (spec 466 L2).
//   periodMs   how often the chain moves (the scheduled publication's own setting; default one hour). Not read here.
//
// THE CONFIRMATION, RUN AGAIN (spec 466 L1). A tick that ends `published` has a final head and no confirmed
// observation of it. The clock does not wait a whole period for that: it runs `confirm()` again `retryAfterMs` later
// (default 12 s), at most `retries` times (default 2), and never so late that it would run into the next tick. A
// retry is the same confirmation under the same checks: it asks the observer, verifies, retains and confirms. It
// publishes nothing, so the chain and the public documents still show only the schedule. A tick that ends `pending`
// is retried the same way, because a head that could not be read looks the same from here. A tick that threw is not
// retried.
//
// AN ACT THAT AWAITS THE CHAIN (spec 466 L12). Once a period the tick fixes the next head and sends its commitment.
// While that act is not final nothing is delivered, so the clock does not leave it for the next tick: the retry
// carries it (`confirm` looks the commitment up, finalizes, publishes the lists and asks the observer), and is run
// up to `ACT_RETRIES` times while the answer is still "in flight". The act's content and its time were fixed by the
// tick; a retry sends nothing new and starts nothing, so the chain still shows only the schedule.
//
// One run at a time. The alarm is armed again on every run, whatever the run did, and on first use (`ensure`). Tick
// times are multiples of `everyMs` on the wall clock, so they do not drift with how long a tick or a retry took.
//
// WHAT IS STORED is serving-plane only (repository rule: the vault is the record): when the last tick ran, what it
// answered, how long it took, the retry that followed it, counts by outcome, and fixed words for why a run did not
// get further. It names no credential and no member. Wiped, the next `ensure` arms the alarm and the first tick
// writes it again; the publication's own progress is in the issuer vault (`credential.publication:schedule`).
import type { ScheduledPublicationReply } from './issuer-scheduled-publication.js';

export const DEFAULT_TICK_MS = 120_000;
export const MAX_TICK_MS = 180_000;
export const DEFAULT_PERIOD_MS = 3_600_000;

export interface ClockStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
/** What an operator reads. Times are Unix milliseconds. */
export interface ClockStatus {
  everyMs: number;
  /** The next alarm (a tick or a retry), or null when none is armed (the clock has never been used). */
  nextTickAtMs: number | null;
  ticks: number;
  /** The last tick: when it started and finished, and what the scheduled publication answered. */
  lastTick: { atMs: number; startedAtMs?: number; state: ScheduledPublicationReply['state'] | 'failed'; sequence?: number } | null;
  /** The confirmation run again for the last tick: which try it was, when it finished and what it answered. Null
   *  when the last tick needed none. */
  lastRetry: { atMs: number; startedAtMs: number; attempt: number; state: ScheduledPublicationReply['state'] | 'failed' } | null;
  /** The last tick that found a new head final on chain: the head's sequence and when the clock saw it. */
  lastPublication: { atMs: number; sequence: number } | null;
  /** The last run (a tick or its retry) whose head was confirmed by a fresh independent observation. */
  lastObservation: { atMs: number; sequence: number } | null;
  /** One fixed word for why the last run did not end `observed`; null when it did. Never a value from the tick. */
  lastError: string | null;
  /** How ticks have ended since the counts began: observed by the tick itself, observed by its retry, or neither. */
  outcomes: { observed: number; byRetry: number; unconfirmed: number };
  /** How often each fixed word was the first one a run said, for runs that did not end `observed`. */
  refusals: Record<string, number>;
}
type Kept = Omit<ClockStatus, 'everyMs' | 'nextTickAtMs'> & {
  /** A retry that is armed: the try it will be and the scheduled time of the tick after it. */
  retry?: { attempt: number; nextTickAtMs: number };
  /** True while the last tick is neither observed nor given up: it is counted once, when that is known. */
  open?: boolean;
};
type Run = (words: string[]) => Promise<ScheduledPublicationReply>;

export interface PublicationClockOptions {
  storage: ClockStorage;
  now(): number; // ms
  everyMs?: number;
  /**
   * One scheduled tick. `words` collects the fixed words the ports say while it runs (no verified head, no read-back,
   * a witness dated after this clock, ...); the first one is kept as `lastError` when the tick does not end observed.
   */
  tick: Run;
  /** The confirmation alone, for a tick that did not end `observed`. Absent, nothing is run again. */
  confirm?: Run;
  /** How long after an unconfirmed run the confirmation runs again. Default 12 s; 10 to 15 s. */
  retryAfterMs?: number;
  /** How many times a tick's confirmation is run again. Default 2; 0 to 3. */
  retries?: number;
}

export const DEFAULT_RETRY_AFTER_MS = 12_000;
export const DEFAULT_RETRIES = 2;
/** A retry starts no later than this long before the next tick, so the tick is not held up. */
export const RETRY_MARGIN_MS = 25_000;
/** How many times the clock asks about an act that only awaits the chain, between two ticks (spec 466 L12). */
export const ACT_RETRIES = 8;
const flying = (reply: ScheduledPublicationReply) => reply.state === 'pending' && reply.inFlight === true;
const MAX_WORDS = 32;
const WORD = /^[a-z][a-z0-9_]{0,63}$/;
const KEY = 'clock';
/** An urgent change asked for a tick now (`soon`). Kept in storage: the object may be built again before it runs. */
const SOON = 'clock-soon';

export function tickInterval(value: unknown): number {
  const everyMs = value === undefined || value === null || value === '' ? DEFAULT_TICK_MS : Number(value);
  // At 180 s or more one tick that confirms nothing lets the retained witness age out; under a second is a busy loop.
  if (!Number.isSafeInteger(everyMs) || everyMs < 1000 || everyMs >= MAX_TICK_MS) throw Error('publication_clock_invalid');
  return everyMs;
}

export function createPublicationClock(options: PublicationClockOptions) {
  const { storage, now } = options;
  const everyMs = tickInterval(options.everyMs);
  const retryAfterMs = options.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS, retries = options.retries ?? DEFAULT_RETRIES;
  if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 10_000 || retryAfterMs > 15_000 ||
      !Number.isSafeInteger(retries) || retries < 0 || retries > 3) throw Error('publication_clock_invalid');
  let running: Promise<void> | null = null;
  const next = () => { const at = now(); return at + (everyMs - (at % everyMs)); };
  const kept = async (): Promise<Kept> => ({
    ticks: 0, lastTick: null, lastRetry: null, lastPublication: null, lastObservation: null, lastError: null,
    outcomes: { observed: 0, byRetry: 0, unconfirmed: 0 }, refusals: {},
    ...((await storage.get<Partial<Kept>>(KEY)) ?? {}),
  });

  /** Arm the alarm if none is armed. Called on first use and from the Worker's own cron, so a clock that lost its
   *  alarm starts again without anybody issuing anything. Returns the time of the next alarm. */
  async function ensure(): Promise<number> {
    const armed = await storage.getAlarm();
    if (armed !== null && armed > now() - everyMs) return armed;
    const at = next();
    await storage.setAlarm(at);
    return at;
  }

  /** Run a tick or a confirmation. A throw is a failed run with its fixed word first. */
  async function ran(run: Run) {
    const words: string[] = [];
    let reply: ScheduledPublicationReply | null = null;
    try { reply = await run(words); }
    catch (e) { words.unshift(e instanceof Error && WORD.test(e.message) ? e.message : 'tick_failed'); }
    const observed = reply?.state === 'observed';
    const error = observed ? null
      : words.find((w) => WORD.test(w)) ?? (reply ? 'not_' + (reply.state === 'pending' ? 'final' : 'observed') : 'tick_failed');
    return { reply, error };
  }
  function counted(refusals: Record<string, number>, word: string | null) {
    if (word === null || (!(word in refusals) && Object.keys(refusals).length >= MAX_WORDS)) return refusals;
    return { ...refusals, [word]: (refusals[word] ?? 0) + 1 };
  }
  /** When the confirmation may run again after a run that ended unconfirmed now, or null when it may not. An act
   *  that only awaits the chain is asked about up to `ACT_RETRIES` times: the question is a few reads, and the
   *  answer changes when the next block is final, which no fixed small number of tries is sure to reach. */
  function retryAt(attempt: number, nextTickAtMs: number, inFlight = false): number | null {
    if (!options.confirm || attempt > (inFlight ? Math.max(retries, ACT_RETRIES) : retries)) return null;
    const at = now() + retryAfterMs;
    return at <= nextTickAtMs - RETRY_MARGIN_MS ? at : null;
  }

  /** One scheduled tick. Returns the time of the next alarm: a retry, or the next tick. */
  async function once(): Promise<number> {
    const startedAtMs = now();
    const { reply, error } = await ran(options.tick);
    const before = await kept();
    const atMs = now(), nextTickAtMs = next();
    const sequence = reply && reply.state !== 'pending' ? reply.sequence : undefined;
    const again = reply && reply.state !== 'observed' ? retryAt(1, nextTickAtMs, flying(reply)) : null;
    const outcomes = { ...before.outcomes };
    // A tick left open by a clock that stopped (a deploy, a wiped alarm) is unconfirmed.
    if (before.open) outcomes.unconfirmed++;
    if (reply?.state === 'observed') outcomes.observed++;
    else if (again === null) outcomes.unconfirmed++;
    await storage.put(KEY, {
      ...before,
      ticks: before.ticks + 1,
      lastTick: { atMs, startedAtMs, state: reply ? reply.state : 'failed', ...(sequence === undefined ? {} : { sequence }) },
      lastRetry: null,
      lastPublication: sequence !== undefined && sequence !== before.lastPublication?.sequence ? { atMs, sequence } : before.lastPublication,
      lastObservation: reply?.state === 'observed' ? { atMs, sequence: reply.sequence } : before.lastObservation,
      lastError: error,
      outcomes, refusals: counted(before.refusals, error),
      retry: again === null ? undefined : { attempt: 1, nextTickAtMs },
      open: again !== null,
    } satisfies Kept);
    return again ?? nextTickAtMs;
  }

  /** The confirmation of the last tick, run again. Returns the time of the next alarm. */
  async function retry(due: NonNullable<Kept['retry']>): Promise<number> {
    const startedAtMs = now();
    const { reply, error } = await ran(options.confirm!);
    const before = await kept();
    const atMs = now();
    // Still unconfirmed: once more, if there is a try and the time left. A throw ends the retries.
    const again = reply && reply.state !== 'observed' ? retryAt(due.attempt + 1, due.nextTickAtMs, flying(reply)) : null;
    const outcomes = { ...before.outcomes };
    if (reply?.state === 'observed') outcomes.byRetry++;
    else if (again === null) outcomes.unconfirmed++;
    await storage.put(KEY, {
      ...before,
      lastRetry: { atMs, startedAtMs, attempt: due.attempt, state: reply ? reply.state : 'failed' },
      lastObservation: reply?.state === 'observed' ? { atMs, sequence: reply.sequence } : before.lastObservation,
      lastError: error,
      outcomes, refusals: counted(before.refusals, error),
      retry: again === null ? undefined : { attempt: due.attempt + 1, nextTickAtMs: due.nextTickAtMs },
      open: again !== null,
    } satisfies Kept);
    // The tick after it keeps its scheduled time, even when this run ended past it.
    return again ?? due.nextTickAtMs;
  }

  return {
    everyMs,
    ensure,
    /** The alarm handler. Single flight: a second call while a run is in progress joins it. The alarm is always
     *  armed again: for the retry of an unconfirmed tick, or for the next fixed time. */
    async alarm(): Promise<void> {
      if (!running) {
        running = (async () => {
          let at: number | null = null;
          try {
            // Asked for now: a whole tick, not the last one's confirmation. The mark is taken down first, so a request
            // made while this run is in progress puts up its own and is answered by a run after this one.
            const soon = await storage.get<boolean>(SOON) === true;
            if (soon) await storage.put(SOON, false);
            const due = soon ? undefined : (await kept().catch(() => null))?.retry;
            // A retry that is due before the tick after it. Past that time the tick runs and the retry is dropped.
            at = due && options.confirm && now() < due.nextTickAtMs ? await retry(due) : await once();
          }
          catch { /* the status could not be written; the next fixed time runs again */ }
          finally {
            try {
              const again = await storage.get<boolean>(SOON).catch(() => false) === true;
              await storage.setAlarm(again ? now() : at ?? next());
            } finally { running = null; }
          }
        })();
      }
      return running;
    },
    /** An urgent change moved the head: run a tick now, so that its lists are published now and not at the next fixed
     *  time. It decides nothing and publishes nothing itself. The fixed times stay as they are. */
    async soon(): Promise<void> {
      await storage.put(SOON, true);
      await storage.setAlarm(now());
    },
    async read(): Promise<ClockStatus> {
      const { retry: _retry, open: _open, ...status } = await kept();
      return { everyMs, nextTickAtMs: await storage.getAlarm(), ...status };
    },
  };
}
