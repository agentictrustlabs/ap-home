// THE ISSUER'S CLOCK (Ring 0 spec 465 §6.2.0: "the head is committed on a schedule"; §6.2.3: a Durable Object).
//
// It calls the scheduled publication's `tick()` at fixed times, whether or not anything was issued or revoked, so the
// chain and the public documents show a clock and never the moment a credential was created. This file is the
// clock's logic over a small storage port; the Durable Object that holds the alarm is in estate-issuer-worker.ts.
//
//   everyMs    how often `tick()` runs. Default 120 s; 180 s or more is refused. The independent observer keeps one
//              reading for 180 s and its witness is valid for 300 s from the observation, so a tick every 120 s
//              always holds a witness with at least 60 s of life when the next reading appears. A tick that gets the
//              same reading back changes nothing: the head confirmed before stays in force until a new one is.
//   periodMs   how often the chain moves (the scheduled publication's own setting; default one hour). Not read here.
//
// One tick at a time. The alarm is armed again on every run, whatever the run did, and on first use (`ensure`). The
// times are multiples of `everyMs` on the wall clock, so they do not drift with how long a tick took.
//
// WHAT IS STORED is serving-plane only (repository rule: the vault is the record): when the last tick ran, what it
// answered, and one fixed word for why it did not get further. It names no credential and no member. Wiped, the next
// `ensure` arms the alarm and the first tick writes it again; the publication's own progress is in the issuer vault
// (`credential.publication:schedule`).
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
  /** The next alarm, or null when none is armed (the clock has never been used). */
  nextTickAtMs: number | null;
  ticks: number;
  /** The last tick: when it finished and what the scheduled publication answered. */
  lastTick: { atMs: number; state: ScheduledPublicationReply['state'] | 'failed'; sequence?: number } | null;
  /** The last tick that found a new head final on chain: the head's sequence and when the clock saw it. */
  lastPublication: { atMs: number; sequence: number } | null;
  /** The last tick whose head was confirmed by a fresh independent observation. */
  lastObservation: { atMs: number; sequence: number } | null;
  /** One fixed word for why the last tick did not end `observed`; null when it did. Never a value from the tick. */
  lastError: string | null;
}
type Kept = Omit<ClockStatus, 'everyMs' | 'nextTickAtMs'>;

export interface PublicationClockOptions {
  storage: ClockStorage;
  now(): number; // ms
  everyMs?: number;
  /**
   * One scheduled tick. `words` collects the fixed words the ports say while it runs (no verified head, no read-back,
   * a witness dated after this clock, ...); the first one is kept as `lastError` when the tick does not end observed.
   */
  tick(words: string[]): Promise<ScheduledPublicationReply>;
}

const WORD = /^[a-z][a-z0-9_]{0,63}$/;
const KEY = 'clock';

export function tickInterval(value: unknown): number {
  const everyMs = value === undefined || value === null || value === '' ? DEFAULT_TICK_MS : Number(value);
  // 180 s or more would let the retained witness age out between two readings; under a second is a busy loop.
  if (!Number.isSafeInteger(everyMs) || everyMs < 1000 || everyMs >= MAX_TICK_MS) throw Error('publication_clock_invalid');
  return everyMs;
}

export function createPublicationClock(options: PublicationClockOptions) {
  const { storage, now } = options;
  const everyMs = tickInterval(options.everyMs);
  let running: Promise<void> | null = null;
  const next = () => { const at = now(); return at + (everyMs - (at % everyMs)); };
  const kept = async (): Promise<Kept> => (await storage.get<Kept>(KEY)) ??
    { ticks: 0, lastTick: null, lastPublication: null, lastObservation: null, lastError: null };

  /** Arm the alarm if none is armed. Called on first use and from the Worker's own cron, so a clock that lost its
   *  alarm starts again without anybody issuing anything. Returns the time of the next tick. */
  async function ensure(): Promise<number> {
    const armed = await storage.getAlarm();
    if (armed !== null && armed > now() - everyMs) return armed;
    const at = next();
    await storage.setAlarm(at);
    return at;
  }

  async function once() {
    const words: string[] = [];
    let reply: ScheduledPublicationReply | null = null;
    try { reply = await options.tick(words); }
    catch (e) { words.unshift(e instanceof Error && WORD.test(e.message) ? e.message : 'tick_failed'); }
    const before = await kept();
    const atMs = now();
    const sequence = reply && reply.state !== 'pending' ? reply.sequence : undefined;
    const said = words.find((w) => WORD.test(w));
    await storage.put(KEY, {
      ticks: before.ticks + 1,
      lastTick: { atMs, state: reply ? reply.state : 'failed', ...(sequence === undefined ? {} : { sequence }) },
      lastPublication: sequence !== undefined && sequence !== before.lastPublication?.sequence ? { atMs, sequence } : before.lastPublication,
      lastObservation: reply?.state === 'observed' ? { atMs, sequence: reply.sequence } : before.lastObservation,
      lastError: reply?.state === 'observed' ? null : said ?? (reply ? 'not_' + (reply.state === 'pending' ? 'final' : 'observed') : 'tick_failed'),
    } satisfies Kept);
  }

  return {
    everyMs,
    ensure,
    /** The alarm handler. Single flight: a second call while a tick runs joins it. The alarm is always armed again. */
    async alarm(): Promise<void> {
      if (!running) {
        running = (async () => {
          try { await once(); }
          catch { /* the status could not be written; the next fixed time runs again */ }
          finally {
            try { await storage.setAlarm(next()); } finally { running = null; }
          }
        })();
      }
      return running;
    },
    async read(): Promise<ClockStatus> {
      return { everyMs, nextTickAtMs: await storage.getAlarm(), ...(await kept()) };
    },
  };
}
