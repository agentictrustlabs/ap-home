// THE ISSUER'S SCHEDULED PUBLICATION (Ring 0 spec 465 §6.2.0, "the head is committed on a schedule").
// Private issuer harness only. The operator's host calls `tick()` at fixed times, whether or not anything was issued
// or revoked. It is the ONLY caller of the status act that moves the head, sends the on-chain commitment and asks the
// independent observer. An issuance calls none of it (estate-membership-issuance.ts), so the chain and the public
// documents show a clock and never the moment a credential was created.
//
//   confirm()                    between two ticks: carries an act the tick left awaiting the chain to finality,
//                                then step 3 of `tick()`. It never starts an act and never fixes an act's content.
//   tick()                       1. finish an act that was interrupted;
//                                2. when a new period has begun, publish the next head (`acts.publish`), submit its
//                                   commitment, finalize it;
//                                3. ask the observer for the current head and confirm its read-back. This runs on
//                                   every tick: a retained observation is fresh for at most five minutes, and a
//                                   credential is delivered only under a fresh one.
//   change(command, { urgent })  keeps a suspension, reinstatement or revocation for the next scheduled act. With
//                                `urgent` it publishes at once, which is a public event by its nature.
//
// The record below is this clock's own progress. It names no credential and no member.
import type { CredentialStatusCommand, CredentialStatusHeadV1, Hex32 } from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import type { createIssuerStatusActs, StatusRefusal } from './credential-status-acts.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

type Acts = ReturnType<typeof createIssuerStatusActs>;
type Publication = { operation: Hex32; head: CredentialStatusHeadV1; commitment: Hex32 };

export interface ScheduledPublicationV1 {
  type: 'IssuerScheduledPublicationV1';
  issuer: string;
  /** The period this act belongs to: `floor(now / periodMs)` when it was started. */
  slot: number;
  /** The head sequence this act replaces. */
  sequence: number;
  /** Started outside the schedule by the operator's urgent path. */
  urgent?: true;
  /** This period's act found an issuer with no credential at all: there was no successor head to publish. */
  empty?: true;
  publication?: Publication;
  /** Commands the act left out, with the reason. They are not applied and must be issued again. */
  refused?: StatusRefusal[];
  finalized?: true;
  /** The last observation confirmed for this act's head. Replaced by each later tick's observation. */
  confirmed?: { receiptDigest: Hex32; at: number };
}
export type ScheduledPublicationReply =
  /** Nothing could move now (an unfinalized commitment, stale finality, a lost race). The next run resumes.
   *  `inFlight` is set when the act's content is fixed and its commitment is not final yet: only the chain is awaited. */
  | { state: 'pending'; inFlight?: true }
  /** The head is final on chain; no fresh independent observation is confirmed for it, so nothing is delivered. */
  | { state: 'published'; sequence: number }
  /** The head is final and its observation is confirmed now. */
  | { state: 'observed'; sequence: number };

export interface ScheduledPublicationOptions {
  acts: Pick<Acts, 'publish' | 'defer' | 'finalize' | 'confirm' | 'readConfirmedHead'>;
  /** The journal's current finalized head; null while an act is pending or finality is stale. */
  finalizedHead(): Promise<{ head: CredentialStatusHeadV1 } | null>;
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded'>;
  /** The issuer: the Connect agent's address on the estate's chain. */
  issuer: string;
  chainId: number;
  now(): number; // ms
  /** The length of one period. A new head is published once per period, at the first tick inside it. */
  periodMs: number;
  /** The issuer's delegated transaction ceremony for the exact zero-value resolver call of this head. It looks an
   *  uncertain transaction up before any retry, and answers `final` only for the finalized matching commitment. */
  submit(publication: Publication): Promise<'final' | 'pending'>;
  /** The independent observer's retained receipt for this head, or null while there is none. */
  observe(head: CredentialStatusHeadV1): Promise<Hex32 | null>;
  /** The pause between two looks at a publication another run is finishing. Default: a timer. */
  wait?(ms: number): Promise<void>;
}
/** How long an urgent change waits for a publication already under way: at least twelve seconds, beside its own work. */
const URGENT_TRIES = 25, URGENT_WAIT_MS = 500;

export function createScheduledPublication(options: ScheduledPublicationOptions) {
  const { acts, vault, now, periodMs } = options;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const owner = options.issuer.toLowerCase(), issuer = 'eip155:' + options.chainId + ':' + owner;
  if (!/^0x(?!0{40}$)[0-9a-f]{40}$/.test(owner) || !Number.isSafeInteger(options.chainId) || options.chainId < 1 ||
      !Number.isSafeInteger(periodMs) || periodMs < 1000) throw Error('invalid_scheduled_publication');
  const key = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'schedule';
  const pending: ScheduledPublicationReply = { state: 'pending' };
  const inFlight: ScheduledPublicationReply = { state: 'pending', inFlight: true };

  async function load() {
    const row = await vault.readStored(owner, key);
    if (!row) return null;
    const d = row.data as ScheduledPublicationV1;
    if (row.deleted || d?.type !== 'IssuerScheduledPublicationV1' || d.issuer !== issuer || !Number.isSafeInteger(d.slot) ||
        !Number.isSafeInteger(d.sequence) || d.sequence < 1) throw Error('scheduled_publication_invalid');
    return { d, rev: row.rev };
  }
  /** One step forward under compare-and-set. Two hosts cannot both move the clock. */
  async function save(rev: number, next: ScheduledPublicationV1) {
    try { await vault.writeGuarded(owner, key, next, { expectRev: rev }); }
    catch (e) { if (e instanceof VaultRevConflictError) throw Error('scheduled_publication_changed'); throw e; }
    return { d: next, rev: rev + 1 };
  }
  type Kept = NonNullable<Awaited<ReturnType<typeof load>>>;
  // True while the call in progress holds an act with fixed content that is not final yet. One call at a time.
  let flying = false;

  /** Move one act to finality, or as far as it goes now. Every step is the same act on a retry. */
  async function carry(kept: Kept, slot: number): Promise<Kept> {
    if (!kept.d.publication) {
      const r = await acts.publish(kept.d.sequence, { urgent: kept.d.urgent === true });
      // An issuer with no credential has no successor head (credential-status-acts.ts). This period publishes
      // nothing; the next period asks again. A tick inside the period does not, so the first publication is still
      // at a scheduled time.
      if (!r) return kept.d.empty ? kept : save(kept.rev, { ...kept.d, empty: true });
      // The act belongs to the period in which its content was fixed.
      kept = await save(kept.rev, { ...kept.d, slot, publication: { operation: r.operation, head: r.head, commitment: r.call.commitment },
        ...(r.refused.length ? { refused: r.refused } : {}) });
    }
    const publication = kept.d.publication!;
    // From here until the act is final only the chain is awaited, whatever stops this call.
    flying = true;
    if (await options.submit(structuredClone(publication)) !== 'final') return kept;
    await acts.finalize(publication.operation, publication.head);
    const done = await save(kept.rev, { ...kept.d, finalized: true });
    flying = false;
    return done;
  }

  /** Ask the observer about the current head and confirm what it kept. Scheduled; never called for an issuance. */
  async function witness(kept: Kept): Promise<ScheduledPublicationReply> {
    const current = await options.finalizedHead();
    if (!current) return pending;
    const sequence = current.head.sequence;
    const published: ScheduledPublicationReply = { state: 'published', sequence };
    try {
      const receiptDigest = await options.observe(structuredClone(current.head));
      if (!receiptDigest) return published;
      await acts.confirm(receiptDigest);
      if (!await acts.readConfirmedHead(issuer, receiptDigest)) return published;
      // The journal holds the confirmation; this copy is the operator's view, and losing a race for it changes nothing.
      if (kept.d.finalized && kept.d.sequence + 1 === sequence && kept.d.confirmed?.receiptDigest !== receiptDigest)
        await save(kept.rev, { ...kept.d, confirmed: { receiptDigest, at: Math.floor(now() / 1000) } }).catch(() => {});
      return { state: 'observed', sequence };
    } catch {
      return published;
    }
  }

  /**
   * `through` is the urgent path: the act that replaces head `through` must have run, whatever the period. It is a
   * sequence and not a flag, so repeating an urgent call cannot publish twice.
   */
  async function run(through?: number): Promise<ScheduledPublicationReply> {
    flying = false;
    try {
      const slot = Math.floor(now() / periodMs);
      if (!Number.isSafeInteger(slot)) return pending;
      let kept = await load();
      const resumed = !!kept && !kept.d.finalized && !kept.d.empty;
      if (kept && resumed) {
        kept = await carry(kept, slot);
        if (kept.d.publication && !kept.d.finalized) return inFlight;
      }
      // One scheduled act per tick: an act finished late is not followed by another in the same call. The urgent
      // path is the exception, because the act it finished was fixed before the urgent command was kept.
      const urgent = through !== undefined && !!kept &&
        (kept.d.empty ? kept.d.sequence <= through : !!kept.d.finalized && kept.d.sequence < through);
      if (!kept || urgent || (!resumed && slot > kept.d.slot)) {
        const head = await options.finalizedHead();
        if (!head) return pending;
        kept = await carry(await save(kept?.rev ?? -1, { type: 'IssuerScheduledPublicationV1', issuer, slot, sequence: head.head.sequence,
          ...(urgent ? { urgent: true as const } : {}) }), slot);
        if (kept.d.publication && !kept.d.finalized) return inFlight;
        // An urgent act is final here. The clock is woken next and does the rest: the lists first, then the observer.
        if (urgent && kept.d.finalized) return { state: 'published', sequence: kept.d.sequence + 1 };
      }
      return await witness(kept);
    } catch {
      // A busy journal, stale finality or a lost race: nothing moved that the next run will not resume.
      return flying ? inFlight : pending;
    }
  }

  /**
   * The rest of the last tick's work, between two ticks (spec 466 L1, L12). It starts no act and fixes no content:
   *   - an act whose content the tick fixed and whose commitment is not final yet is carried to finality (`submit`
   *     looks the commitment up first, so nothing is sent that was already sent), then observed;
   *   - an act that is already final is observed.
   * An act with no fixed content is the next tick's work: its content belongs to a scheduled time.
   */
  async function confirm(): Promise<ScheduledPublicationReply> {
    flying = false;
    try {
      let kept = await load();
      if (!kept) return pending;
      if (!kept.d.finalized && !kept.d.empty) {
        if (!kept.d.publication) return pending;
        kept = await carry(kept, kept.d.slot);
        if (!kept.d.finalized) return inFlight;
      }
      return await witness(kept);
    } catch {
      return flying ? inFlight : pending;
    }
  }

  return {
    /** Call at fixed times, more often than the retained observation lives (five minutes). Safe to call at any time. */
    tick: () => run(),
    /**
     * Finish what the last tick left (spec 466 L1, L12): carry an act that only awaits the chain, then ask the
     * observer and confirm. It starts no act. `pending` with `inFlight` while the commitment is still not final.
     */
    confirm,
    /**
     * A suspension, reinstatement or revocation. It is applied by the next scheduled act; with `urgent` the act runs
     * now. The reply says whether the command was kept, and for an urgent one how far its publication got.
     */
    async change(command: CredentialStatusCommand, mode: { urgent?: boolean } = {}) {
      // A PUBLICATION ALREADY UNDER WAY IS NOT A REFUSAL (L55). The hourly act and an urgent one can meet. While the
      // journal is pending there is no head to apply a change to, so the urgent caller helps that act to its end (the
      // same step the clock repeats; only the exact same successor can resume) and then applies its own.
      if (mode.urgent === true) {
        for (let tries = 0; !await options.finalizedHead(); tries++) {
          if (tries >= URGENT_TRIES) return { outcome: 'refused' as const, reason: 'publication_in_progress' };
          await confirm();
          if (tries) await wait(URGENT_WAIT_MS);
        }
      }
      const kept = await acts.defer(command);
      if (kept.outcome !== 'queued' || mode.urgent !== true) return kept;
      return { ...kept, publication: await run(kept.sequence) };
    },
    /** This clock's record, for the operator: the last act, what it refused, the observation it confirmed. */
    async read() { return (await load())?.d ?? null; },
  };
}
