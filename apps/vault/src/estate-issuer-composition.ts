// THE ESTATE ISSUER'S COMPOSITION ROOT (Ring 0 spec 465 §6.2.3 "Where it runs": Workers in the operator's account
// with a Durable Object). It builds the harness (estate-membership-host.ts) from an installation's ports. It forks
// none of their logic: every decision below is one of the modules it joins, or a port the installation binds.
//
// WHAT RUNS WHERE
//   an issuance (`endpoint`, `service`)   writes in the issuer vault and reads the estate's own chain reader. It calls
//                                         no observer, no Commons reader and no finality service of another operator:
//                                         the observation it is delivered under was verified by the clock and is read
//                                         back from `verdicts` (below). Nothing outside the estate and its operator
//                                         learns that, or when, a credential was created (§6.2.0).
//   the clock (`tick`, `confirmAgain`)    the only caller of `submit` and of the observer. It asks the observer for
//                                         the read-back, then for the witness straight after, verifies the witness on
//                                         Commons at a verified head ONCE per run (spec 466 L3), and keeps the verdict
//                                         for the rest of the run and for the issuances between two ticks.
//   the operator (`enrol`, `change`)      enrolment at sequence 1 and status commands. Only these and the clock may
//                                         move the journal; an issuance asking to is refused by `authorize`.
import {
  credentialDigestOf as digest, credentialStatusHead, restoreCredentialStatusSlots, type CredentialStatusCommand, type CredentialStatusHeadV1, type Hex32,
} from '@agenticprimitives/verifiable-credentials';
import type { Address, Hex } from 'viem';
import { INVENTORY_PREFIX, createIssuerStatusActs, type IssuerActOptions } from './credential-status-acts.js';
import { issuerStatusStore, PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { VaultRevConflictError } from './db.js';
import { custodyReader, entryPointNonce, estateMembershipHost, memberCustodyRule, memberSettledAt, statusSubmission, type SendAsAgent } from './estate-membership-host.js';
import { noObserver, retainedObservation } from './estate-membership-ports.js';
import type { IssuerObserver } from './issuer-observer-port.js';
import { createPublicationJournal, createStatusFinalityReader, statusCommitmentCall, type StatusProfile } from './issuer-publication-journal.js';
import { createPublicationObserver } from './issuer-publication-observer.js';
import { DEFAULT_PERIOD_MS, tickInterval } from './issuer-publication-clock.js';
import { createIssuerStatusReceiptStore, type IssuerStatusReceiptOptions } from './issuer-status-receipt.js';
import { createVaultStatusSource } from './issuer-status-projection.js';
import type { ScheduledPublicationReply } from './issuer-scheduled-publication.js';
import type { PinnedChainPort } from './verified-chain.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';
import { nameOwnedNow } from '../../agent-runtime/src/evidence/operator-chain.js';
import { estateCredentialRowsAt, estateCredentialType, type EstateEvidencePorts, type EstateIssuanceKey, type EstateCredentialTypeRow, type VerifyMailboxReceipt } from '../../agent-runtime/src/estate-credential-types.js';

type Jwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
type Verdict = NonNullable<Awaited<ReturnType<IssuerStatusReceiptOptions['verifyObserver']>>>;

/** The installation's public pins (`ESTATE_ISSUER_HOST`, JSON). No secret and no token is a pin. */
export interface EstateIssuerPins {
  estate: string; estateName: string; homeOrigin: string; chainId: number;
  /** The Connect service agent, and its vc+jwt key as the DID names it and as the key service knows it. */
  issuer: Address; keyId: string; akcsKeyId: string;
  /** The two facet key ids, JOSE then SD-JWT. */
  facets: readonly [string, string];
  publicKeyJwk: Jwk;
  /** The estate's status profile: the town's profile resolver and the registered predicate. */
  resolver: Address; predicate: Hex32;
  entryPoint: Address;
  /** The independent observer's account on another chain: `eip155:<chain>:<lowercase address>`. */
  observerId: string;
  /** The chain deployments the two finality services must name. */
  townEpoch: string; commonsEpoch: string;
  /** SHA-256 (lowercase hex) of three different tokens: the runtime's caller, the independent approver, the operator. */
  callerSha256: string; approverSha256: string; operatorSha256: string;
  /** The Connect issuer's accreditation link and the one root this estate trusts. */
  accreditation: { uid: Hex32; chainId: number }; rootDigest: Hex32;
  /** How often the chain moves. Default one hour. */
  periodMs?: number;
  /** How often the clock ticks. Default 120 s; 180 s or more is refused (issuer-publication-clock.ts). */
  tickMs?: number;
}

const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const addr = (v: unknown): v is Address => typeof v === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);
const sha = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const PIN_KEYS = ['accreditation', 'akcsKeyId', 'approverSha256', 'callerSha256', 'chainId', 'commonsEpoch', 'entryPoint', 'estate', 'estateName', 'facets', 'homeOrigin',
  'issuer', 'keyId', 'observerId', 'operatorSha256', 'predicate', 'publicKeyJwk', 'resolver', 'rootDigest', 'townEpoch'];

/** Parse and check the pins. A member that is not named above, or a value of the wrong shape, stops the host. */
export function estateIssuerPins(text: string | undefined): EstateIssuerPins {
  let p: EstateIssuerPins;
  try { p = JSON.parse(text ?? '') as EstateIssuerPins; } catch { throw Error('issuer_host_not_configured'); }
  const keys = p && typeof p === 'object' ? Object.keys(p).filter((k) => k !== 'periodMs' && k !== 'tickMs').sort() : [];
  const jwk = p?.publicKeyJwk;
  if (keys.join() !== PIN_KEYS.join() || !/^[a-z][a-z0-9-]{1,30}$/.test(p.estate) || typeof p.estateName !== 'string' || !p.estateName ||
      typeof p.homeOrigin !== 'string' || !p.homeOrigin.startsWith('https://') || new URL(p.homeOrigin).origin !== p.homeOrigin ||
      !Number.isSafeInteger(p.chainId) || p.chainId < 1 || !addr(p.issuer) || !addr(p.resolver) || !addr(p.entryPoint) || !hash(p.predicate) ||
      !Array.isArray(p.facets) || p.facets.length !== 2 || p.facets[0] !== p.keyId || typeof p.akcsKeyId !== 'string' || !p.akcsKeyId ||
      !jwk || Object.keys(jwk).sort().join() !== 'crv,kty,x,y' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof p.observerId !== 'string' || !/^eip155:[1-9]\d{0,15}:0x[0-9a-f]{40}$/.test(p.observerId) || p.observerId.startsWith('eip155:' + p.chainId + ':') ||
      typeof p.townEpoch !== 'string' || !p.townEpoch || typeof p.commonsEpoch !== 'string' || !p.commonsEpoch ||
      ![p.callerSha256, p.approverSha256, p.operatorSha256].every(sha) || new Set([p.callerSha256, p.approverSha256, p.operatorSha256]).size !== 3 ||
      !hash(p.rootDigest) || !hash(p.accreditation?.uid) || !Number.isSafeInteger(p.accreditation.chainId) || p.accreditation.chainId < 1 ||
      Object.keys(p.accreditation).sort().join() !== 'chainId,uid' ||
      (p.periodMs !== undefined && (!Number.isSafeInteger(p.periodMs) || p.periodMs < 60_000)) ||
      (p.tickMs !== undefined && !Number.isSafeInteger(p.tickMs))) throw Error('issuer_host_not_configured');
  tickInterval(p.tickMs); // 180 s or more is refused here, before anything runs
  return p;
}

/** The town's accreditation service (`town-accreditation`, spec 465 §6.2.2): Core `resolveAccreditation` over its own
 *  finalized readers. The question is the one the estate's trust reader asks (estate-membership-trust.ts). */
export interface AccreditationService {
  resolve(question: { issuer: string; accreditation: { uid: Hex32; chainId: number }; credentialType: string; typeDefinition: Hex32; at: number; rootDigest: Hex32 }):
    Promise<{ decision: string; root?: { digest?: string } } | null>;
}
/** The verdicts the clock kept, one per reading (spec 466 L1): serving-plane only (the Durable Object's storage).
 *  Keeping the verdict of a new reading never removes the verdict of the reading before it: until the new reading is
 *  confirmed in the journal, issuances are still delivered under the earlier one, for as long as it is fresh. Wiped,
 *  nothing is delivered until the next tick verifies again. */
export interface VerdictCache {
  get(receiptDigest: Hex32): Promise<Verdict | null>;
  put(receiptDigest: Hex32, verdict: Verdict): Promise<void>;
}

/** Receipt records: kept for three lives, the newest always, and removed a bounded number per tick (spec 466 L17). */
export const RECEIPT_KEEP_MS = 15 * 60_000;
export const RECEIPT_KEEP_NEWEST = 8;
export const RECEIPT_PRUNE_MAX = 24;
const RECEIPT_NAME = /^vault:credential\.publication:0x[0-9a-f]{64}$/;

/** At most this many verdicts are kept. A reading is made about every two minutes and a verdict lives five, so three
 *  can be fresh at once; the fourth place is slack. */
export const MAX_KEPT_VERDICTS = 4;
/**
 * The kept verdicts after one more is added (spec 466 L1). One per reading, newest first; a verdict leaves when it
 * has passed its own `freshUntilMs`, when the same reading is verified again, or when it is the oldest of more than
 * `MAX_KEPT_VERDICTS`. It never leaves because a newer reading arrived: the journal may still name the older one.
 */
export function keepVerdict(kept: readonly Verdict[] | undefined, verdict: Verdict, at: number): Verdict[] {
  const others = (Array.isArray(kept) ? kept : []).filter((v) => v && v.receiptDigest !== verdict.receiptDigest &&
    Number.isSafeInteger(v.freshUntilMs) && at < v.freshUntilMs);
  return [verdict, ...others].sort((a, b) => b.observedAtMs - a.observedAtMs).slice(0, MAX_KEPT_VERDICTS);
}

export interface EstateIssuerPorts {
  pins: EstateIssuerPins;
  now(): number; // ms
  /** The issuer's own vault: every operation authorized against the issuer's current key binding, external KEK only. */
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded' | 'livePrefix' | 'page'> & Partial<Pick<DemoVault, 'remove'>>;
  /** The estate's chain, read through the operator's own reader, pinned to the town finality service's verified head. */
  town: PinnedChainPort;
  /** The observer's chain (AP Commons), pinned to the federation's verified head. Read by the clock only. */
  commons: PinnedChainPort;
  /** The independent observer; null when none is bound (nothing is ever observed, so nothing is delivered). */
  observer: IssuerObserver | null;
  accreditation: AccreditationService | null;
  /**
   * Set for ONE issuance request (`open`, `record`, `advance`), never for the clock or an operator call (spec 466 L5).
   * Inside that one request the chain is read once and the town is asked about a row's accreditation once: the
   * reading and the answer are reused by the steps of the same request, the reading only while it is inside its own
   * freshness limit. Nothing is kept after the request, and nothing is shared between two requests. `report`
   * receives the request's durations and counts by fixed name (numbers only).
   */
  request?: { report: Record<string, number> };
  /** The clock's kept proofs, read by a request; and the clock's own keeping of them (credential-status-acts.ts). */
  proofs?: IssuerActOptions['proofs'];
  proven?: IssuerActOptions['proven'];
  /** The clock's: is a proof of this head kept? */
  proofKept?(head: string): Promise<boolean>;
  /** The pause while an `open` waits for another request's signature. Default: a timer. */
  wait?(ms: number): Promise<void>;
  /** The issuer agent's transaction ceremony; null when none is bound (no commitment is ever sent). */
  send: SendAsAgent | null;
  verdicts: VerdictCache;
  /**
   * The public status set (issuer-list-publisher.ts), bound in the clock only. Called on every scheduled tick with a
   * final head, BEFORE the observer is asked, so the observer reads the documents of the head it is asked about.
   * Absent, this host publishes no lists.
   */
  publishLists?: (publication: ListPublicationPorts) => Promise<void>;
  /** Private controller verification only, scoped to the AP1 reserved policy. */
  reserved?: EstateEvidencePorts['reserved'];
  /** The mailbox challenge as this host pins it. Absent, the email row is refused at `open`. */
  mailbox?: { audience: string; verifyMailboxReceipt: VerifyMailboxReceipt };
}

/** How long one reading of the chain answers for the clock or the operator, if nothing was sent since. */
const ACT_READING_MS = 4_000;
/** What the list publisher is given: the projection of the issuer's histories into slots, and the release check. */
export interface ListPublicationPorts {
  /** The journal's final head: one finality reading, no replay of the inventory. Null while there is none. */
  head(): Promise<{ issuer: string; sequence: number; inventoryDigest: string } | null>;
  source: ReturnType<typeof createVaultStatusSource>;
  authorizeRelease(head: { issuer: string; sequence: number; count: number; inventoryDigest: string; freshUntilMs: number }): Promise<boolean>;
}

export type EnrolmentReply = { state: 'enrolled'; sequence: number } | { state: 'pending' };

export function composeEstateIssuer(ports: EstateIssuerPorts) {
  const { pins, now, vault, town, commons, observer, accreditation, verdicts } = ports;
  const owner = pins.issuer, caip = 'eip155:' + pins.chainId + ':' + owner;
  const profile: StatusProfile = { chainId: pins.chainId, issuer: owner, resolver: pins.resolver, predicate: pins.predicate };
  // The reserved policy has the same accredited type definition. Its distinct
  // policy digest is admitted here only while this installation opts in.
  const own = estateCredentialRowsAt(pins.homeOrigin);
  const issuing = ports.reserved ? [...own, estateCredentialType('reserved')] : own;
  const rows = new Map<string, EstateCredentialTypeRow>(issuing.map((row) => [row.profile(pins.homeOrigin).pins.policyDigest, row]));
  const commitmentOf = (head: CredentialStatusHeadV1) => statusCommitmentCall(profile, head).commitment;

  // Fixed words for the operator's status read. Never a value from a request, a record or an answer.
  let words: string[] = [];
  // Durations and counts of one run of the clock, by fixed name (spec 466 L11). Numbers only.
  let spans: Record<string, number> = ports.request?.report ?? {};
  const span = (name: string, by: number) => { if (Number.isFinite(by)) spans[name] = (spans[name] ?? 0) + by; };
  async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
    const started = now();
    try { return await run(); } finally { span(name + '_ms', now() - started); }
  }
  // The verdicts of this run of the clock, by receipt digest (spec 466 L3). Emptied when a run starts.
  let verified = new Map<Hex32, Verdict>();
  // An issuance's log line carries only durations and counts, so a fixed word is also counted there by its name.
  const say = (word: string) => { if (!words.includes(word)) words.push(word); span('said_' + word, 1); };
  // Who is acting. An issuance is `null`: it may read the journal and nothing else.
  let acting: null | 'clock' | 'operator' = null;
  async function as<T>(who: 'clock' | 'operator', run: () => Promise<T>): Promise<T> {
    const before = acting;
    acting = who;
    try { return await run(); } finally { acting = before; }
  }

  const finality = createStatusFinalityReader(profile, town, now);
  const readTown = async () => {
    span('town_readings', 1);
    try { return await timed('town', finality); }
    catch (e) { say(e instanceof Error && /^[a-z_]{1,40}$/.test(e.message) ? 'town_' + e.message : 'town_read_failed'); throw e; }
  };
  // ONE READING PER REQUEST (spec 466 L5). An issuance request asks for the final state of the chain three or four
  // times within a few seconds (reserve; enqueue; covers). Inside one request the first complete reading answers the
  // others, while it is inside its own freshness limit: the limit every use of a reading already checks. A refused
  // reading is never kept.
  //
  // THE CLOCK AND THE OPERATOR (L54) share one for `ACT_READING_MS`, and only between two sends. The commitment is the
  // issuer account's own property and `submit` is what writes it, so what is on chain changes in an act exactly when the
  // act sends. Whatever was read before a send is dropped when it returns.
  let reading: ReturnType<typeof readTown> | null = null;
  let acted: { at: number; reading: ReturnType<typeof readTown> } | null = null;
  const readForAct = async () => {
    if (acted && now() - acted.at < ACT_READING_MS) {
      const kept = await acted.reading.catch(() => null);
      if (kept && now() < kept.freshUntilMs) { span('town_readings_reused', 1); return kept; }
    }
    const mine = { at: now(), reading: readTown() };
    acted = mine;
    try { return await mine.reading; } catch (e) { if (acted === mine) acted = null; throw e; }
  };
  const readFinal = async () => {
    if (acting !== null) return readForAct();
    if (!ports.request) return readTown();
    const kept = await reading?.catch(() => null);
    if (kept && now() < kept.freshUntilMs) { span('town_readings_reused', 1); return kept; }
    const next = readTown();
    reading = next;
    try { return await next; } catch (e) { if (reading === next) reading = null; throw e; }
  };

  // ── the observer's evidence ────────────────────────────────────────────────────────────────────────────────────
  // `readObservation` receives the binding (issuer, observer, sequence, receipt digest) and no commitment, so it
  // closes over the current head's: the witness is asked for by the same three fields as the read-back.
  const witnessed = createPublicationObserver({
    issuer: caip, observerId: pins.observerId, now,
    said: (word) => say(word),
    timed: (step, ms) => span(step + '_ms', ms),
    readAgain: () => span('witness_read_again', 1),
    chain: {
      getChainId: () => commons.getChainId(),
      getBlock: async (input) => { try { return await commons.getBlock(input); } catch (e) { say('commons_' + (e instanceof Error && /^[a-z_]{1,40}$/.test(e.message) ? e.message : 'read_failed')); throw e; } },
      getCode: (input) => commons.getCode(input),
      readContract: (input) => commons.readContract(input),
    },
    readFinalizedHead: (account) => journal.readFinalizedHead(account),
    async readObservation(binding) {
      if (!observer) { say('observer_not_bound'); return null; }
      const local = await journal.readFinalizedHead(caip);
      if (!local || local.head.sequence !== binding.sequence) { say('observer_head_not_current'); return null; }
      const witness = await observer.observation({ issuer: caip, sequence: binding.sequence, commitment: commitmentOf(local.head) }) as
        { observedAtMs?: unknown; receiptDigest?: unknown } | null;
      if (!witness) { say('observer_no_witness'); return null; }
      // The verifier refuses a witness dated after this clock. Said by its own word, so clock skew is diagnosable.
      if (typeof witness.observedAtMs === 'number' && witness.observedAtMs > now()) say('observer_clock_ahead');
      else if (witness.receiptDigest !== binding.receiptDigest) say('observer_witness_for_another_reading');
      return witness;
    },
  });
  /**
   * The clock verifies the witness (the observer, Commons at a verified head, ERC-1271) and keeps the verdict. Any
   * other caller gets the kept verdict while it is fresh and makes no call outside the estate: an issuance must not
   * tell the observer, or the reader of another operator's chain, that it is happening.
   *
   * ONCE PER RUN (spec 466 L3). One run of the clock asks about the same witness four times: the receipt store
   * before and after its write, the journal's confirmation, and the read of the confirmed head. The first question
   * is the verification. The others are answered with that verdict, by the rule every issuance already follows: the
   * verdict is for this exact receipt and it has not passed its own `freshUntilMs`. Each consumer still compares it
   * with what it holds (the same evidence reference, the same sequence, its own deadline). A verdict that ages out
   * during the run is refused, not verified again: the witness it came from is no fresher.
   */
  const verifyObserver: IssuerStatusReceiptOptions['verifyObserver'] = async (binding) => {
    if (binding.issuer !== caip || binding.observerId !== pins.observerId || !hash(binding.receiptDigest)) return null;
    const usable = (kept: Verdict | null | undefined): kept is Verdict => !!kept && kept.receiptDigest === binding.receiptDigest &&
      kept.sequence === binding.sequence && kept.issuer === caip && kept.observerId === pins.observerId &&
      Number.isSafeInteger(kept.freshUntilMs) && now() < kept.freshUntilMs;
    if (acting === 'clock') {
      const held = verified.get(binding.receiptDigest);
      if (held) {
        if (usable(held)) return held;
        say('observer_verdict_aged_out');
        return null;
      }
      span('witness_checks', 1);
      const verdict = await timed('witness', () => witnessed(binding));
      if (!verdict) { say('observer_witness_refused'); return null; }
      // A verdict no issuance can read back is not an observation anybody is delivered under.
      try { await verdicts.put(binding.receiptDigest, verdict); }
      catch { say('observer_verdict_not_kept'); return null; }
      verified.set(binding.receiptDigest, verdict);
      return verdict;
    }
    const kept = await verdicts.get(binding.receiptDigest).catch(() => null);
    return usable(kept) ? kept : null;
  };

  // ── authority ──────────────────────────────────────────────────────────────────────────────────────────────────
  /** Is the Connect issuer accredited for this row now? The town's walk decides; null, a throw and any other answer are no. */
  // ONE ANSWER PER ROW PER REQUEST (spec 466 L5): a "yes" or a "no" the town gave this request is the answer for
  // the rest of it. "Unknown" is asked again. Nothing outlives the request.
  const answers = new Map<string, Promise<'yes' | 'no' | 'unknown'>>();
  async function accredited(row: EstateCredentialTypeRow): Promise<'yes' | 'no' | 'unknown'> {
    if (!ports.request || acting !== null) return askAccredited(row);
    const kept = answers.get(row.typeId);
    if (kept && await kept !== 'unknown') { span('accreditation_reused', 1); return kept; }
    const next = askAccredited(row);
    answers.set(row.typeId, next);
    return next;
  }
  async function askAccredited(row: EstateCredentialTypeRow): Promise<'yes' | 'no' | 'unknown'> {
    if (!accreditation) { say('accreditation_not_bound'); return 'unknown'; }
    span('accreditation_asks', 1);
    const started = now();
    try {
      const answer = await accreditation.resolve({ issuer: caip, accreditation: { ...pins.accreditation }, credentialType: row.typeId,
        typeDefinition: row.profile(pins.homeOrigin).pins.definitionDigest, at: Math.floor(now() / 1000), rootDigest: pins.rootDigest });
      if (answer?.decision === 'accredited' && answer.root?.digest === pins.rootDigest) return 'yes';
      say('issuer_not_accredited');
      return answer?.decision === 'indeterminate' || !answer ? 'unknown' : 'no';
    } catch { say('accreditation_unavailable'); return 'unknown'; }
    finally { span('accreditation_ms', now() - started); }
  }
  const approvedCommand = (operationId: string) => VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'approved-command:' + operationId;
  const status: IssuerActOptions = {
    profile, vault, now, observerId: pins.observerId, verifyObserver, readFinal, facets: pins.facets, said: (word: string) => say(word), count: (name) => span(name, 1),
    ...(ports.proofs ? { proofs: ports.proofs } : {}), ...(ports.proven ? { proven: ports.proven } : {}),
    // The journal: anybody may read it. Only the clock and the operator move it, and only the operator enrols.
    authorize: async (request) => request.issuer === caip &&
      (request.action === 'read' || (acting !== null && (request.action !== 'enroll' || acting === 'operator'))),
    authorizeInventory: async (issuer) => issuer === caip,
    // A slot is reserved only for a row this estate issues, while its issuer is accredited for that row.
    authorizeReservation: async (input) => {
      const row = rows.get(input.policyDigest);
      return input.issuer === caip && !!row && await accredited(row) === 'yes';
    },
    authorizeStatus: async ({ request, priorDigest }) => {
      if (request.issuer !== caip) return 'denied';
      if (priorDigest === null) {
        const row = rows.get((request as { policyDigest?: string }).policyDigest ?? '');
        if (!row) return 'denied';
        const answer = await accredited(row);
        return answer === 'yes' ? 'authorized' : answer === 'no' ? 'denied' : 'indeterminate';
      }
      // A suspension, reinstatement or revocation is the operator's act. `change` keeps its approval in the issuer
      // vault before the command is offered; the scheduled act, which runs with nobody present, reads it again.
      const command = request as CredentialStatusCommand;
      const row = await vault.readStored(owner, approvedCommand(command.operationId)).catch(() => null);
      return row && !row.deleted && (row.data as { digest?: string })?.digest === digest(command) ? 'authorized' : 'denied';
    },
  };
  const journal: ReturnType<typeof createPublicationJournal> = createPublicationJournal(status);
  const receipts = createIssuerStatusReceiptStore({ vault, owner, chainId: pins.chainId, observerId: pins.observerId, now, verifyObserver, said: (word) => say(word),
    // The receipt store is written by the clock only.
    authorize: async (r) => r.issuer === caip && r.observerId === pins.observerId && (r.phase === 'read' || acting === 'clock') });

  // ── the three operator ports of the harness ────────────────────────────────────────────────────────────────────
  const custody = custodyReader({ readContract: (input) => town.readAtHead(input) });
  const send = ports.send;
  const sending = send
    ? statusSubmission({ profile, vault, now, reader: town, send,
        nonce: entryPointNonce({ readContract: (input) => town.readAtHead<bigint>(input) }, pins.entryPoint, owner) })
    : async () => { say('sender_not_bound'); return 'pending' as const; };
  const submit: typeof sending = async (publication) => { try { return await sending(publication); } finally { acted = null; } };
  // ── the public status set ───────────────────────────────────────────────────────────────────────────────
  // The projection of the issuer's private histories into list slots, and the check made at each release. Both
  // answer the clock only: an issuance or an operator call cannot enumerate the histories or have a list signed.
  // (An urgent status command by the operator moves the chain at once and then wakes the clock, which publishes its lists.)
  // There is no separate publisher agent in this composition, so no delegation and no ledger entitlement is consulted:
  // the vault opens these records for the issuer itself (its own key binding, per record), exactly as for the
  // journal. The external-host shape, where another agent publishes under a grant, is issuer-publication.ts and is
  // unchanged.
  const source = createVaultStatusSource({ vault, owner, chainId: pins.chainId, expectedLists: pins.facets, now,
    restoreSlots: restoreCredentialStatusSlots, readFinalizedHead: (account) => journal.readFinalizedHead(account),
    authorizeRead: async (request) => request.issuer === caip && acting === 'clock',
    keptRows: (head) => createIssuerStatusActs(status).keptRows(head) });
  const authorizeRelease = async (requested: { issuer: string; sequence: number; count: number; inventoryDigest: string; freshUntilMs: number }) => {
    if (acting !== 'clock' || requested.issuer !== caip) return false;
    const active = await journal.readFinalizedHead(caip).catch(() => null);
    return !!active && active.authenticated === true && active.finalized === true && active.pending === false &&
      active.head.sequence === requested.sequence && active.head.count === requested.count && active.head.inventoryDigest === requested.inventoryDigest &&
      now() < Math.min(active.freshUntilMs, requested.freshUntilMs);
  };

  const listHead = async () => {
    if (acting !== 'clock') return null;
    const active = await journal.readFinalizedHead(caip).catch(() => null);
    return active && active.authenticated === true && active.finalized === true && active.pending === false
      ? { issuer: active.head.issuer, sequence: active.head.sequence, inventoryDigest: active.head.inventoryDigest } : null;
  };
  // On every run of the clock, a tick or the run between two ticks: the publisher signs only when the head moved or
  // the kept set is due, and a run between ticks is what finishes an act that awaited the chain (spec 466 L12).
  const lists = async () => {
    if (!ports.publishLists || acting !== 'clock') return;
    // A set that could not be signed does not stop the tick: the set kept before stays served until it expires.
    try { await timed('lists', () => ports.publishLists!({ head: listHead, source, authorizeRelease })); }
    catch (e) { say(e instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(e.message) ? e.message : 'lists_not_published'); }
  };
  const observeHead = observer
    ? retainedObservation({ issuer: caip, commitment: commitmentOf,
        receipts: { retain: (receipt) => timed('retain', () => receipts.retain(receipt)) },
        async read(question) {
          const readback = await timed('readback', () => observer.observe(question));
          if (!readback) say('observer_no_readback');
          return readback;
        } })
    : async (head: CredentialStatusHeadV1) => { say('observer_not_bound'); return noObserver(head); };
  const observe = async (head: CredentialStatusHeadV1) => { await lists(); return observeHead(head); };

  // THE READINGS EVERY REQUEST NEEDS, BEGUN AT ITS START (spec 466 L15). An issuance request reads the chain's final
  // state once and asks about its row's accreditation once (L5). Both used to start only when the step that needs
  // them was reached, one after the other, behind the custody read. They are begun here, beside the first checks; the
  // steps that need them await the same reading and the same answer. Nothing is decided here, nothing about the
  // person is in either question, and a failure is the failure the step itself would have met.
  const begin = (key?: EstateIssuanceKey) => {
    if (!ports.request || acting !== null) return;
    void readFinal().catch(() => undefined);
    const row = key ? issuing.find((r) => r.key === key) : undefined;
    if (row) void accredited(row).catch(() => undefined);
  };
  const host = estateMembershipHost(
    { estate: pins.estate, estateName: pins.estateName, homeOrigin: pins.homeOrigin, chainId: pins.chainId, issuer: owner, keyId: pins.keyId, akcsKeyId: pins.akcsKeyId },
    { ...status, acceptMember: memberCustodyRule({ estate: pins.estate, chainId: pins.chainId }, custody), memberSettled: memberSettledAt(town), submit, observe, begin, ...(ports.wait ? { wait: ports.wait } : {}),
      periodMs: pins.periodMs ?? DEFAULT_PERIOD_MS, publicKeyJwk: pins.publicKeyJwk, ...(ports.reserved ? { reserved: ports.reserved } : {}), ...(ports.mailbox ? { mailbox: ports.mailbox } : {}),
      ownsName: (order, name) => nameOwnedNow((call) => town.readAtHead(call as Parameters<typeof town.readAtHead>[0]), order, name) },
    pins.callerSha256);
  const store = issuerStatusStore(vault, owner, pins.chainId);

  /**
   * ENROLMENT AT SEQUENCE 1 (docs/runbooks/issuer-publication.md "Enroll the authenticated empty inventory"). The
   * operator's act, safe to repeat: it proves the inventory empty by enumeration, blocks the journal at sequence 0
   * under the planned commitment, sends that one commitment from the issuer's agent, and finalizes head 1 only when
   * the approved reader sees it at a verified head. `pending` means "call again"; nothing is assumed sent or unsent.
   */
  const enrol = (): Promise<EnrolmentReply> => as('operator', async () => {
    const current = await journal.readFinalizedHead(caip);
    if (current) return { state: 'enrolled', sequence: current.head.sequence };
    if ((await store.histories()).length) throw Error('enrolment_inventory_not_empty');
    const head = credentialStatusHead(caip, 1, []);
    const commitment = commitmentOf(head);
    const operation = digest({ type: 'IssuerEnrolmentV1', head, commitment }) as Hex32;
    try {
      await journal.begin(operation, 0, commitment);
      if (await submit({ operation, head, commitment }) !== 'final') return { state: 'pending' };
      await journal.finalize(operation, head);
      return { state: 'enrolled', sequence: 1 };
    } catch (e) {
      // The journal is already past sequence 0, another act holds it, or the chain already carries a commitment this
      // vault has no journal for: this is not an enrolment, and repeating the call will not make it one.
      if (e instanceof Error && /^journal_(?:conflict|busy|duplicate|missing|denied|invalid)$/.test(e.message)) throw e;
      // No verified head, a reader that did not answer, a commitment not final yet: call again.
      return { state: 'pending' };
    }
  });

  /**
   * THE TOWN'S DECISION IS KEPT CURRENT BY BEING ASKED (spec 466 L16). The town's accreditation service keeps a
   * decision current, on its own clock and at its own final heads, for as long as somebody keeps asking for it
   * (three minutes after the last question); a question after that is answered by a new walk of the chain, which
   * takes about seven seconds. On an estate where people arrive minutes apart, every issuance paid for that walk.
   * So the clock asks, once per tick and for each row this issuer issues: the same question an issuance asks, about
   * the issuer and the row, never about a person, on the schedule and never because of an issuance.
   * The answer is NOT kept here and decides nothing here: every issuance still asks the town itself, and the town
   * still answers from its own verified state. A failed question changes nothing and is asked again next tick.
   */
  async function keepAccreditationCurrent(): Promise<void> {
    if (acting !== 'clock' || !accreditation) return;
    const issued = own.filter((row) => row.key !== 'email' || !!ports.mailbox);
    // A "not accredited" or an unavailable town is said in the tick's words, as an issuance would meet it. The tick
    // itself has not failed.
    await Promise.all(issued.map((row) => askAccredited(row).catch(() => 'unknown')));
  }

  /**
   * THE RECEIPTS ARE BOUNDED (spec 466 L17). Every confirmed reading leaves one receipt record, about one every two
   * minutes, and nothing removed them. A receipt is used by the journal and by delivery only inside its life: five
   * minutes from its observation (`observation` in the journal refuses it after that, whatever is stored). So the
   * clock removes receipts that can no longer be used:
   *   kept      every receipt written in the last `RECEIPT_KEEP_MS` (15 minutes: three lives), and always the
   *             `RECEIPT_KEEP_NEWEST` newest whatever their age, so an idle or failing clock never removes the
   *             receipt its journal still names;
   *   removed   the oldest of the rest, at most `RECEIPT_PRUNE_MAX` per tick, row and all.
   * Steady state: about 8 records. A backlog shrinks by `RECEIPT_PRUNE_MAX` per tick. A failed removal is said and
   * tried again at a later tick; it never fails the tick.
   */
  async function pruneReceipts(): Promise<void> {
    if (acting !== 'clock' || !vault.remove) return;
    try {
      const rows = (await vault.livePrefix(owner, VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + '0x'))
        .filter((r) => RECEIPT_NAME.test(r.resource))
        .map((r) => ({ resource: r.resource, at: Date.parse(r.updated_at.includes('T') ? r.updated_at : r.updated_at.replace(' ', 'T') + 'Z') }))
        .sort((a, b) => b.at - a.at);
      span('receipts_kept', rows.length);
      const old = rows.slice(RECEIPT_KEEP_NEWEST).filter((r) => Number.isFinite(r.at) && now() - r.at > RECEIPT_KEEP_MS).reverse().slice(0, RECEIPT_PRUNE_MAX);
      await timed('receipts_prune', async () => { for (let i = 0; i < old.length; i += 8) await Promise.all(old.slice(i, i + 8).map((r) => vault.remove!(owner, r.resource))); });
      span('receipts_removed', old.length);
    } catch { say('receipts_not_pruned'); }
  }
  /** The kept inventory of a head that was replaced is of no use: only the two newest heads' copies stay (L53). */
  async function pruneInventoryCopies(): Promise<void> {
    if (acting !== 'clock' || !vault.remove) return;
    try {
      const copies = (await vault.livePrefix(owner, INVENTORY_PREFIX)).map((r) => ({ resource: r.resource, sequence: Number(r.resource.slice(INVENTORY_PREFIX.length).split(':')[0]) }));
      const newest = [...new Set(copies.map((c) => c.sequence))].sort((a, b) => b - a)[1];
      const old = newest === undefined ? [] : copies.filter((c) => c.sequence < newest).slice(0, RECEIPT_PRUNE_MAX);
      await Promise.all(old.map((c) => vault.remove!(owner, c.resource)));
    } catch { say('inventory_copies_not_pruned'); }
  }

  return {
    host,
    endpoint: host.endpoint,
    journal,
    /** One scheduled tick, as the clock. `said` receives the fixed words of this tick and `report` its durations
     *  and counts by fixed name. */
    async tick(said: string[] = [], report: Record<string, number> = {}): Promise<ScheduledPublicationReply> {
      words = said; spans = report; verified = new Map();
      const reply = await as('clock', () => host.publication.tick());
      // Deliveries of the next minutes need this head's proof (spec 466). It decides nothing about this run's answer.
      if (ports.proofKept) await createIssuerStatusActs(status).prove(ports.proofKept).catch(() => say('inventory_not_proven'));
      await as('clock', keepAccreditationCurrent);
      // Only after a tick that confirmed a reading: the journal then names a receipt written in this run.
      if (reply.state === 'observed') await as('clock', async () => { await Promise.all([pruneReceipts(), pruneInventoryCopies()]); });
      return reply;
    },
    /**
     * The run between two ticks, for a tick that did not end `observed` (spec 466 L1, L12). It starts no act. An act
     * the tick fixed and sent is carried to finality here when the chain has it, and then, as for a tick that ended
     * `published`, the same checks as the tick's own: the lists for the final head, the observer, the witness, the
     * retained receipt, the journal's confirmation and the confirmed head.
     */
    async confirmAgain(said: string[] = [], report: Record<string, number> = {}): Promise<ScheduledPublicationReply> {
      words = said; spans = report; verified = new Map();
      return as('clock', () => host.publication.confirm());
    },
    enrol,
    /**
     * A suspension, reinstatement or revocation, by the operator. The approval is kept first, then the command is
     * offered; the next scheduled act applies it. `urgent` publishes at once, which is a public event by its nature.
     */
    change: (command: CredentialStatusCommand, mode: { urgent?: boolean } = {}) => as('operator', async () => {
      if (command?.issuer !== caip || !hash(command.operationId)) throw Error('issuer_status_refused');
      try { await vault.writeGuarded(owner, approvedCommand(command.operationId), { type: 'IssuerStatusCommandApprovalV1', digest: digest(command) }, { expectRev: -1 }); }
      catch (e) { if (!(e instanceof VaultRevConflictError)) throw e; }
      return host.publication.change(command, mode);
    }),
    /**
     * What an operator reads about this issuer: is it enrolled, has it issued its founding credential (an issuer
     * with no credential publishes nothing, so its first publication would mark its first member), and the
     * scheduled publication's own record. It names no member and no credential.
     */
    async read() {
      const head = await journal.readFinalizedHead(caip).catch(() => null);
      const inventory = (await store.inventory().catch(() => [])).length;
      const waiting = head ? (await vault.livePrefix(owner, VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'intake:' + head.head.sequence + ':origin:').catch(() => [])).length : 0;
      return {
        enrolled: !!head, sequence: head?.head.sequence ?? null,
        /** True once the issuer holds at least one credential, published or waiting for the next scheduled act. */
        founded: inventory + waiting > 0,
        schedule: await host.publication.read().catch(() => null),
      };
    },
  };
}
export type EstateIssuer = ReturnType<typeof composeEstateIssuer>;

/** For a caller holding raw bytes: the constant-time comparison of a bearer token's SHA-256 with a pin. */
export async function tokenMatches(token: string | null | undefined, pinSha256: string): Promise<boolean> {
  if (typeof token !== 'string' || !/^[\w-]{43,128}$/.test(token) || !sha(pinSha256)) return false;
  const seen = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= seen[i]! ^ parseInt(pinSha256.slice(i * 2, i * 2 + 2), 16);
  return diff === 0;
}
export type { Hex };
