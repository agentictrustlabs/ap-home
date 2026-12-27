// ONE TURN OF A RUN, HELD ON DISK WHILE IT ACTS (orchestration `docs/step-lifecycle.md` §4, §5; durable resume is PREVIEW).
//
// Every path that runs an ask — the Ask itself, another agent's ask, a trigger, a message on a thread, a hand-off, a
// delivered answer, the durable workflow — moves its run's checkpoint through this one object, so none can miss a step:
//
//   claim    a turn that continues a stored run first writes that run's next generation, marked in flight. Of two turns that
//            loaded the same row one is accepted; the other runs nothing. A run that waited (for a mandate, an answer) is about
//            to act for the first time, so its claim is refused too while its asker has an unsettled run.
//   keepRun  a new run is stored before its first act, in the one call that also refuses when its asker already has a run
//            nobody has settled. A turn that only reads, or asks for a mandate, never gets here and writes nothing.
//   park     the run waits: the successor of this turn's last write, no longer in flight.
//   release  the turn threw: it is over in this process, and what it did is not known. The run stays unsettled and can be
//            continued at once.
//   finish   the run ended: its record is written and its checkpoint dropped in one step, only while this turn still holds it.
//
// A process that dies between keepRun and park/finish leaves the row in flight. That is what the next ask is shown, and what
// a continue starts from.
import { recordKind, type RunRecordV1, type RunSoFarV1 } from '@agenticprimitives/orchestration';
import { isUnsettled, type RunStore, type UnsettledRunV1 } from '@agenticprimitives/service-host';
import { AWAIT_WINDOW_MS, claimRunForTurn, executedOf, expiryFor, type HarnessRunCheckpointV1 as Checkpoint } from './harness-runs.js';

export type { UnsettledRunV1 };
export { isUnsettled };

/** What a turn's row says about the run, whoever writes it. The rest (what ran, the fence, the clocks) is this module's. */
export type TurnRowV1 = Omit<Checkpoint, 'executed' | 'inFlight' | 'generation' | 'createdAt' | 'updatedAt' | 'expiresAt' | 'awaiting'>;
export interface ParkV1 { awaiting?: Checkpoint['awaiting']; expiresAt?: number; /** Row fields that change with this park (where a routed step waits). */ row?: Partial<TurnRowV1> }
type LiveResult = RunSoFarV1 & { unwinding?: unknown };
/** The record form of what ran (large results as references), for a row. Absent ⇒ kept as it is. */
type FormOf = (at: LiveResult) => Promise<{ plan: unknown; [k: string]: unknown }>;

/** How long a turn that presented no mandate waits for the same person's other act to end, and how fresh that act must be to
 *  count as one that is simply still running. Two saves from one screen follow each other within a second. */
export const OWN_ACT_WAIT_MS = 6_000;
const STILL_RUNNING_MS = 30_000;
/** A row in flight says that a turn runs, or that its process died; nothing can tell which. A continue is taken only once the
 *  row has been silent this long, so pressing Continue on a run that is simply working does not run a second turn beside it. */
export const TAKE_OVER_AFTER_MS = 90_000;

export interface OpenTurnV1 {
  store: RunStore;
  /** The row this turn continues, as loaded; null for a new run. */
  stored: Checkpoint | null;
  row: TurnRowV1;
  form?: FormOf;
  /** This run is a step of another agent's run, which is itself stored and in flight: it is stored without being refused for
   *  that agent's other runs here. */
  stepOfAnotherRun?: boolean;
  /** Whoever continues this run knows its last turn is over (the engine that ran it; the parent run it is a step of). */
  lastTurnIsOver?: boolean;
  /** What arrived is another agent's finished act that this very run asked for: it is taken in whatever else is unsettled, since
   *  it is delivered once. */
  answerDelivered?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** An answer that allowed one send is not kept with a run that may have made it: she is asked again. */
const keptAnswers = (supplied: Checkpoint['supplied']): Checkpoint['supplied'] => supplied.filter((s) => s.confirmed === undefined);

/** Write a row that is about to act, unless its asker has an unsettled run: those are returned, and nothing was written. */
async function startOf(o: OpenTurnV1, row: Checkpoint): Promise<UnsettledRunV1[] | null> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = Date.now() + OWN_ACT_WAIT_MS;
  for (;;) {
    const r = await o.store.start(row);
    if (r.started) return null;
    // The same call again, for a moment, when this turn spends no mandate and what stands before it is an act that is plainly
    // still running: two saves from one screen take turns. An act under a mandate is never queued behind another.
    const now = Date.now();
    const taking = o.row.presented.length === 0 && r.unsettled.every((u) => u.inFlight && now - u.updatedAt < STILL_RUNNING_MS);
    if (!taking || now >= until) return r.unsettled;
    await sleep(400);
  }
}

export class RunTurn {
  /** An earlier turn of this run died, or ended without saying what happened: the loop asks what it left before it acts. */
  readonly interrupted: boolean;
  /** The runs that stopped this one from starting. Nothing was done. */
  unsettled: UnsettledRunV1[] = [];
  #generation: number | undefined;
  /** The row as this turn last wrote it while in flight. */
  #live: Checkpoint | null;
  private constructor(private readonly o: OpenTurnV1, live: Checkpoint | null) {
    this.#live = live;
    this.#generation = live?.generation;
    this.interrupted = o.stored?.inFlight === true || o.stored?.executed?.interrupted === true;
  }

  /** Claim the stored run, or open a new one. `refused` ⇒ another turn is advancing it, or finished it: run nothing. */
  static async open(o: OpenTurnV1): Promise<RunTurn | { refused: string; unsettled?: UnsettledRunV1[] }> {
    if (!o.stored) return new RunTurn(o, null);
    if (!o.lastTurnIsOver && stillWorking(o.stored)) return { refused: STILL_WORKING_WORDS };
    const { inFlight: _was, ...prior } = o.stored;
    // What this turn brought is kept with the claim: if it dies, whoever continues has the mandates and the answers.
    const mine: Checkpoint = { ...prior, asker: o.row.asker, presented: o.row.presented, supplied: keptAnswers(o.row.supplied), updatedAt: Date.now() };
    const live: Checkpoint = { ...mine, inFlight: true, generation: (o.stored.generation ?? 0) + 1 };
    if (isUnsettled(o.stored) || o.stepOfAnotherRun || o.answerDelivered) return await claimRunForTurn(o.store, mine, { inFlight: true }) ? new RunTurn(o, live) : { refused: SUPERSEDED_WORDS };
    try {
      const unsettled = await startOf(o, live);
      return unsettled ? { refused: unsettledWords(unsettled), unsettled } : new RunTurn(o, live);
    } catch (e) {
      if (/advanced or finished by another turn/.test(e instanceof Error ? e.message : String(e))) return { refused: SUPERSEDED_WORDS };
      throw e;
    }
  }

  /** The run is on disk: it was claimed, or it was stored because it was about to act. It must end in `park` or `finish`. */
  get held(): boolean { return this.#generation !== undefined; }
  get stored(): Checkpoint | null { return this.o.stored; }

  /** The checkpoint handed to the loop, marked when an earlier turn left something unsaid. */
  resume<E extends object>(executed: E | undefined): (E & { interrupted?: true }) | undefined {
    return executed ? { ...executed, ...(this.interrupted ? { interrupted: true as const } : {}) } : undefined;
  }

  /** `runIntent({ keepRun })`. A throw here means nothing (more) was done. */
  readonly keepRun = async (at: RunSoFarV1): Promise<void> => {
    const { store, stored } = this.o;
    const now = Date.now();
    const generation = (this.#generation ?? 0) + 1;
    const row: Checkpoint = {
      ...this.#row(), supplied: keptAnswers(this.o.row.supplied), ...(stored?.awaiting ? { awaiting: stored.awaiting } : {}),
      executed: await this.#executed(at), inFlight: true, generation,
      expiresAt: expiryFor(undefined, now), createdAt: stored?.createdAt ?? now, updatedAt: now,
    };
    if (this.#generation !== undefined || this.o.stepOfAnotherRun) await store.save(row);
    else {
      const unsettled = await startOf(this.o, row);
      if (unsettled) { this.unsettled = unsettled; throw new Error('an earlier run is not settled'); }
    }
    this.#generation = generation;
    this.#live = row;
  };

  async park(result: LiveResult, p: ParkV1): Promise<void> {
    const now = Date.now();
    const generation = (this.#generation ?? 0) + 1;
    const live = result.unwinding ? { unwinding: result.unwinding } : {};
    await this.o.store.save({
      ...this.#row(), ...(p.row ?? {}), ...(p.awaiting ? { awaiting: p.awaiting } : {}),
      executed: { ...(await this.#executed(result)), ...live } as Checkpoint['executed'], generation,
      expiresAt: p.expiresAt ?? expiryFor(p.awaiting, now), createdAt: this.o.stored?.createdAt ?? now, updatedAt: now,
    });
    this.#generation = generation;
    this.#live = null;
  }

  /** This turn ended by throwing. Its run is unsettled; nobody needs to wait to continue it. A run that had never been asked to
   *  act, and was not about to, goes back to what it was. */
  async release(): Promise<void> {
    if (!this.#live) return;
    const { inFlight: _live, ...row } = this.#live;
    const generation = this.#generation! + 1;
    this.#live = null;
    await this.o.store.save({ ...row, ...(row.executed ? { executed: { ...row.executed, interrupted: true } } : {}), generation, updatedAt: Date.now() })
      .catch((e: unknown) => console.warn(`[run ${row.runRef}] left in flight:`, e instanceof Error ? e.message : String(e)));
  }

  /** Write the terminal record and drop the row. Null ⇒ this turn no longer held the run: nothing was written, record nothing.
   *  Returns the record as kept: a run a steward took over keeps the asker it was opened under, and names who finished it. */
  async finish(record: RunRecordV1): Promise<RunRecordV1 | null> {
    const agent = this.o.row.addressee;
    let kept = record;
    if (this.o.stored?.openToStewards) {
      const prior = await this.o.store.getRecord(agent, record.runRef);
      const owner = String((prior as { asker?: unknown } | null)?.asker ?? '').toLowerCase();
      if (owner && owner !== String((record as { asker?: unknown }).asker ?? '').toLowerCase()) kept = { ...record, asker: owner, answeredBy: record.asker } as RunRecordV1;
    }
    const { finished } = await this.o.store.finish(agent, kept, { generation: this.#generation! });
    this.#live = null;
    if (finished) return kept;
    // Canceled while it ran: the cancel stands, and the record still says what ran (the store keeps the mark).
    const now = await this.o.store.getRecord(agent, record.runRef);
    if ((now as { canceled?: unknown } | null)?.canceled) { await this.o.store.putRecord(agent, kept); return kept; }
    return null;
  }

  #row(): TurnRowV1 {
    // `awaiting` and the fence are this write's own; everything else a stored run carries stays with it.
    const { inFlight: _live, awaiting: _asked, executed: _ran, generation: _g, expiresAt: _e, ...prior } = this.o.stored ?? ({} as Partial<Checkpoint>);
    return { ...prior, ...this.o.row } as TurnRowV1;
  }
  async #executed(at: LiveResult): Promise<NonNullable<Checkpoint['executed']>> {
    return executedOf(this.o.form ? await this.o.form(at) : (at as never), at as never, this.interrupted);
  }
}

/** Is this row's turn plainly still at work? Past `TAKE_OVER_AFTER_MS` of silence it may be continued. */
export const stillWorking = (cp: Pick<Checkpoint, 'inFlight' | 'updatedAt'>, now = Date.now()): boolean => cp.inFlight === true && now - cp.updatedAt < TAKE_OVER_AFTER_MS;

/** Did the run end? A run that is waiting is never finished, whatever words its reply came out as. */
export const ended = (result: { outcome?: unknown }): boolean => recordKind(result as never) === 'terminal';

/** What a reply waits for, as its row says it. */
export function awaitingOfReply(reply: { kind: string; prompt?: { kind: string; prompt: string; stepRef: string; digest?: unknown }; stepRef?: string; capability?: string; text?: string; commitment?: unknown }, words: (capability: string) => string, now = Date.now()): NonNullable<Checkpoint['awaiting']> | undefined {
  const until = (kind: string) => now + (AWAIT_WINDOW_MS[kind as 'data'] ?? AWAIT_WINDOW_MS.data);
  if (reply.kind === 'prompt' && reply.prompt) return { kind: reply.prompt.kind as 'data', prompt: reply.prompt.prompt, stepRef: reply.prompt.stepRef, expiresAt: until(reply.prompt.kind) };
  if (reply.kind === 'authority_required') return { kind: 'authority', prompt: `${words(reply.capability ?? 'this act')} — needs your mandate`, stepRef: reply.stepRef ?? 's0', expiresAt: until('authority') };
  if (reply.kind === 'waiting') return { kind: 'commitment', prompt: reply.text ?? '', stepRef: reply.stepRef ?? 's0', expiresAt: until('commitment'), commitment: reply.commitment as never };
  return undefined;
}

/** What a run waits for when its reply did not say it (a surface that cannot show the question was told so in words). */
export const awaitingOfResult = (result: { prompt?: { kind: string; prompt: string; stepRef: string } | undefined }): NonNullable<Checkpoint['awaiting']> | undefined =>
  result.prompt ? awaitingOfReply({ kind: 'prompt', prompt: result.prompt }, (id) => id) : undefined;

/** The intent a turn runs under. A run that may already have acted is continued under the exact intent it acted under: what it
 *  spent is found by that intent's digest, and a rebuilt one (another asker's, another zone's) would find nothing. */
export function intentOfTurn<I extends { goal: string; context?: Record<string, unknown> }>(stored: Checkpoint | null, rebuilt: I): I {
  return stored?.intent && isUnsettled(stored) ? (stored.intent as I) : rebuilt;
}

/** What she is told before a new act is started over an unsettled one. `shown` false ⇒ the reader is a connected client, which
 *  is told that something waits and not what it was. */
export function unsettledWords(runs: readonly UnsettledRunV1[], shown = true): string {
  const [first] = runs;
  const more = runs.length > 1 ? ` (and ${runs.length - 1} more)` : '';
  const which = shown ? `An earlier ask, "${first!.message}"${more},` : 'An earlier ask';
  const where = shown ? '' : ' at your Home';
  return first!.inFlight
    ? `Nothing was done. ${which} is still running or stopped part way, and may already have acted. Continue it or cancel it${where} first, then ask this again.`
    : `Nothing was done. ${which} may already have acted and waits for you to say so. Settle it or cancel it${where} first, then ask this again.`;
}
export const NOT_KEPT_WORDS = 'This run could not be stored before it acted, so it stopped there. Nothing more was done. Ask again.';
export const STILL_WORKING_WORDS = 'This run may still be working. Nothing ran here. Try again in a minute or two, or cancel it.';
export const SUPERSEDED_WORDS = 'Another turn is already continuing this run, or has finished it. Nothing ran here. Open it again in a moment.';
export const OVERTAKEN_WORDS = 'Another turn advanced or finished this run while this one was working, so this one is not on the record. Open the run to see where it stands.';

/** The loop refused to act because the run could not be stored (`run_not_kept`), for whichever reason. */
export const wasNotKept = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 'run_not_kept';
