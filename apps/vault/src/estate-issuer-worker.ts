// THE ESTATE ISSUER'S TWO WORKER SHAPES, inside the vault Worker (Ring 0 spec 465 §6.2.3 "Where it runs").
//
//   EstateMembershipHost     a private `WorkerEntrypoint`: service binding only, no route, no public host. The estate
//                            runtime's `ESTATE_MEMBERSHIP_ISSUER` binding names it (`entrypoint = "EstateMembershipHost"`)
//                            and keeps the request contract it always had (three POSTs, its own caller token).
//   IssuerPublicationClock   a Durable Object whose alarm calls the scheduled publication's `tick()` at fixed times.
//
// WHY INSIDE THE VAULT WORKER. The harness reads and writes the issuer's own records (reservations, the intake, the
// journal, deliveries) under the issuer agent as owner, with compare-and-set and guard conditions, dozens per act.
// Here every one of them goes through the vault's own per-record gate (`authorizePersonVaultOp`: the issuer's current
// key binding and vault-key authorization, external KEK only), in process. A harness in another Worker would need a
// generic private record interface on the vault for it to call: a second way in, and a hop per record. No record is
// copied anywhere: the Durable Object keeps the alarm, the last tick's status and the last observation verdict, all
// of which the next tick writes again.
//
// The classes are made by a factory because the per-record gate lives in index.ts, which exports them.
import { logCallTimes, timeCall } from '@ap-home/shared/call-times';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { issueStatusRevision, verifyStatusRevision, type CredentialStatusCommand, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { classifiedSignatureVerifier } from '@ap-home/shared/classified-signature';
import { facetLiveness, parseEstateIssuer } from '@ap-home/shared/estate-issuer';
import { createPublicClient, http } from 'viem';
import { composeEstateIssuer, estateIssuerPins, keepVerdict, tokenMatches, type AccreditationService, type EstateIssuer, type EstateIssuerPins,
  type EstateIssuerPorts, type ListPublicationPorts, type VerdictCache } from './estate-issuer-composition.js';
import { issuerObserver } from './issuer-observer-port.js';
import { MAX_KEPT_INVENTORIES, provenPart, type ProvenInventory, type ProvenPart } from './credential-status-acts.js';
import { FreshKeys } from './dek-cache.js';
import type { KeyAhead } from './credential-status-store.js';
import { createPublicationClock, type ClockStatus } from './issuer-publication-clock.js';
import type { ScheduledPublicationReply } from './issuer-scheduled-publication.js';
import { finalitySource, jsonRpc, pinnedChainPort, type Finality } from './verified-chain.js';
import { createListPublisher, publicationSnapshot, servePublishedStatus, statusSetUrls, type ListPublicationStatus, type PublishedStatusSet, type ServedStatus } from './issuer-list-publisher.js';
import { reservedTerms } from '@ap-home/shared/person-access';
import { reservedVerifier } from '../../agent-runtime/src/reserved-evidence.js';
import { mailboxEvidencePorts, type MailboxReceiptPinEnv } from '../../agent-runtime/src/estate-mailbox-receipt.js';
import { estatePublicationClient } from '../../agent-runtime/src/evidence/estate-publication-broker.js';
import { createRemotePublication } from '../../agent-runtime/src/issuer-publication-remote.js';
import type { DemoVault } from './vault.js';
import { ACCOUNT_EMAIL_STEPS, createAccountEmailStore, type AccountEmailStep } from './account-email-store.js';
import { parseAccountEmailSettings } from '../../agent-runtime/src/account-email/settings.js';

type Vault = Pick<DemoVault, 'readStored' | 'writeGuarded' | 'livePrefix' | 'page'> & Partial<Pick<DemoVault, 'remove'>> & KeyAhead;
type Verdict = NonNullable<Awaited<ReturnType<VerdictCache['get']>>>;

/** What the operator binds on the vault Worker for an estate that issues. All optional: unset, the host is not installed. */
export interface EstateIssuerEnv extends MailboxReceiptPinEnv {
  // `MAILBOX_RECEIPT_JWK` · `MAILBOX_RECEIPT_ESTATE` · `MAILBOX_RECEIPT_ORIGIN` · `MAILBOX_RECEIPT_AUDIENCE`: the mailbox
  // challenge service's PUBLIC key and the three values a receipt must name (Ring 0 spec 465 §6.3 rule 2). All four
  // unset: this host does not issue Email Verified. Some set, or naming another estate or Home: the host stops.
  /** Account-only Email Verified (apps/agent-runtime/src/account-email/settings.ts, JSON). Unset, its steps are refused. */
  ACCOUNT_EMAIL?: string;
  RESERVED_ESTATE_MEMBER?: string;
  ESTATE_ID?: string;
  CHAIN_ID?: string;
  /** The installation's public pins (`EstateIssuerPins`, JSON). */
  ESTATE_ISSUER_HOST?: string;
  /** `open` while the operator enrols this issuer: the clock then runs the enrolment act until head 1 is final. A
   *  final switch: remove it once `read()` says `enrolled`. Any other value, or none, and the clock never enrols. */
  ISSUER_ENROLMENT?: string;
  /** The estate's chain through the operator's own reader. The vault's existing secret. */
  RPC_URL: string;
  /** AP Commons, read by the clock only (the observer's account lives there). */
  COMMONS_RPC_URL?: string;
  /** The town chain's finality service: a service binding (`verifiedHead()`), or its HTTP form. Exactly one. */
  TOWN_FINALITY?: Finality;
  TOWN_FINALITY_URL?: string;
  /** The federation's Commons finality service: a service binding in the same account, or its HTTP form. Exactly one. */
  COMMONS_FINALITY?: Finality;
  COMMONS_FINALITY_URL?: string;
  /** The independent observer (another operator's account), over HTTPS only. */
  ISSUER_OBSERVER_URL?: string;
  /** The town's accreditation walk. */
  MEMBERSHIP_ACCREDITATION?: AccreditationService;
  /** The issuer agent's transaction ceremony: ONE zero-value call from the issuer's agent carrying exactly `nonce`
   *  (decimal). The runtime Worker's private entrypoint `IssuerSender` (apps/agent-runtime/src/issuer-sender.ts): it
   *  sends only the status commitment call its own pins allow. It answers `final` or `pending` and throws on a refusal;
   *  the submitter reads the chain itself before and after, so the answer is never what makes a head final here. */
  ISSUER_SENDER?: { send(input: { sender: string; to: string; data: string; nonce: string; token?: string }): Promise<unknown> };
  /** This host's caller token for the sender (a Worker secret). The sender pins its SHA-256. */
  ISSUER_SENDER_TOKEN?: string;
  ISSUER_CLOCK?: DurableObjectNamespace;
  /**
   * THIS WORKER AGAIN, by its default `fetch` (Ring 0 spec 466 L50). A Worker's placement moves only its default
   * `fetch` handler: a named entrypoint and an RPC method run where their CALLER runs. So the issuer ran beside the
   * person, and each of the 10 to 20 vault reads and writes of one step crossed the country by itself. Bound, the
   * entrypoint hands the whole step to the placed handler (`placed`, below) and it crosses once. The caller's own
   * token is checked there, exactly as here. Unset: the step runs where it was called.
   */
  ISSUER_PLACED?: { fetch(request: Request): Promise<Response> };

  // ── the list publisher (issuer-list-publisher.ts). All unset: this Worker publishes no lists. Some set: it says
  //    `list_publisher_not_configured` on every tick and publishes nothing. ─────────────────────────────────────────
  /** The issuer's public record, `ap.estate-issuer.v1` with `statusMode: "vault"`: the same JSON as the runtime's
   *  `ISSUER` var (the two facets, their key ids in the key service and their anchored documents). */
  ESTATE_ISSUER_RECORD?: string;
  /** The revision key, public values only: `{ keyId: "issuer-publication:…", publicKeyJwk }`. */
  ISSUER_REVISION?: string;
  /** The estate station's publication process on the operator's host (apps/agent-runtime/src/evidence/
   *  estate-publication-server.ts, loopback 8799): a private VPC service, and this estate's caller token for it (a
   *  secret; the station pins its SHA-256). It makes all four status signatures. This Worker holds NO key-service
   *  token for a list or a revision: the estate's status keys are in a tenant only the operator's host reaches. */
  ESTATE_PUBLICATION?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  ESTATE_PUBLICATION_TOKEN?: string;
  /** WHICH ARRANGEMENT makes the status signatures. Unset: the estate station's publication process, over the VPC
   *  service above. `direct`: the estate's signer Worker (apps/agent-runtime/src/evidence/estate-signer-worker.ts),
   *  and then `ESTATE_PUBLICATION` is a private SERVICE binding to that Worker. The request goes to the route of the
   *  arrangement the setting names. Each party knows only its own route, so a binding left pointing at the other
   *  arrangement publishes nothing. Any other value is `list_publisher_not_configured`. There is no second path. */
  ESTATE_SIGNING?: string;
  /** For the facets' liveness check (the issuer's ERC-1271 signature over each facet document). */
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
}

/** The private host's origin. It is not a hostname anybody can reach. */
export const ISSUER_HOST_ORIGIN = 'https://estate-membership-issuer.internal';
const PUBLISHER_SETTINGS = ['ESTATE_ISSUER_RECORD', 'ISSUER_REVISION', 'ESTATE_PUBLICATION', 'ESTATE_PUBLICATION_TOKEN'] as const;

/**
 * The list publisher from this installation's settings, for the clock. Null when none of its settings is present;
 * `list_publisher_not_configured` when only some are, or when the record names another issuer, Home or pair of
 * facets than the host's own pins.
 */
export interface ListPublisherSeams {
  /** Which declared facets are live on chain. Default: read from the estate's chain (`facetLiveness`). */
  liveness?: (record: NonNullable<ReturnType<typeof parseEstateIssuer>>) => ReturnType<typeof facetLiveness>;
  /** The pause while an `open` waits for another request's signature. Default: a timer. */
  wait?(ms: number): Promise<void>;
}
const timedSign = <A extends unknown[], R>(sign: (...a: A) => Promise<R>) => (...a: A) => timeCall('station/sign', () => sign(...a));

export function listPublisher<E extends EstateIssuerEnv>(env: E, publication: ListPublicationPorts, pins: EstateIssuerPins,
  store: { get(): Promise<PublishedStatusSet | undefined>; put(set: PublishedStatusSet): Promise<void> }, now: () => number = Date.now, seams: ListPublisherSeams = {}) {
  const present = PUBLISHER_SETTINGS.filter((k) => env[k] !== undefined && env[k] !== '');
  if (!present.length) return null;
  const bad = (): never => { throw Error('list_publisher_not_configured'); };
  if (present.length !== PUBLISHER_SETTINGS.length || !env.UNIVERSAL_SIGNATURE_VALIDATOR?.trim()) bad();
  if (env.ESTATE_SIGNING !== undefined && env.ESTATE_SIGNING !== 'direct') bad();
  let record: NonNullable<ReturnType<typeof parseEstateIssuer>>;
  let revision: { keyId: string; publicKeyJwk: { kty: string; crv: string; x: string; y: string } };
  try { record = parseEstateIssuer(env.ESTATE_ISSUER_RECORD)!; revision = JSON.parse(env.ISSUER_REVISION!); } catch { return bad(); }
  const jose = record?.facets.find((f) => f.suite === 'es256-vc-jose'), sdJwt = record?.facets.find((f) => f.suite === 'es256-sd-jwt');
  if (!record || record.statusMode !== 'vault' || record.agent.toLowerCase() !== pins.issuer || record.chainId !== pins.chainId || record.facets.length !== 2 ||
      jose?.document.facet.keyId !== pins.facets[0] || sdJwt?.document.facet.keyId !== pins.facets[1] ||
      !revision || Object.keys(revision).sort().join() !== 'keyId,publicKeyJwk' ||
      // The revision key is named for the issuer's JOSE facet, as the builder creates it (`issuer-publication:<estate>-connect-1`).
      revision.keyId !== 'issuer-publication:' + pins.facets[0].split(':').at(-1)) return bad();
  const client = createPublicClient({ transport: http(env.RPC_URL.trim()) });
  const signatures = classifiedSignatureVerifier(client as never, { usv: env.UNIVERSAL_SIGNATURE_VALIDATOR!.trim() });
  // One publication reads the vault's view once (issuer-list-publisher.ts `publicationSnapshot`).
  const snapshot = publicationSnapshot({ now, source: publication.source, authorizeRelease: publication.authorizeRelease });
  const { source, authorizeRelease } = snapshot;
  let service: ReturnType<typeof createRemotePublication>;
  try {
    service = createRemotePublication({
      publisher: { issuer: record, homeOrigin: pins.homeOrigin, now,
        liveness: () => seams.liveness ? seams.liveness(record) : facetLiveness(record, { client: client as never, signatures, nowMs: now() }) },
      source, authorizeRelease,
      core: { issueStatusRevision: issueStatusRevision as never, verifyStatusRevision: verifyStatusRevision as never },
      publicationKeyId: revision.keyId, publicKeyJwk: revision.publicKeyJwk,
      // One request per publication, to the operator's host. Every returned signature is verified here against its
      // pinned public key before a byte is kept.
      sign: timedSign(estatePublicationClient(env.ESTATE_PUBLICATION, env.ESTATE_PUBLICATION_TOKEN?.trim(), pins.estate, env.ESTATE_SIGNING === 'direct' ? 'direct' : 'station')),
    });
  } catch { return bad(); }
  const publisher = createListPublisher({ now, issuer: 'eip155:' + pins.chainId + ':' + pins.issuer, urls: statusSetUrls(pins.homeOrigin, pins.facets), store,
    head: () => publication.head(), current: () => service.current(), publish: () => snapshot.during(() => service.publish()) });
  return publisher;
}

/** The vault's own gate for one record operation of the issuer's (index.ts). Throws unless it is authorized. */
export interface OpenIssuerVault<E> {
  (env: E, owner: string, resource: string, op: 'read' | 'write', keys?: FreshKeys): Promise<Vault>;
  /** Ask the key service now for the data key of a write to come (dek-cache.ts). It authorizes nothing. */
  keyAhead?(env: E, owner: string, resource: string, keys: FreshKeys): Promise<void>;
}

/**
 * The same vault with its operations counted and timed into `report` by fixed name (numbers only), for the operator's
 * log. `vault_trips` counts every operation, `vault_wall_ms` the time during which at least one was in progress. The
 * `_ms` of one kind is a sum, so operations that overlap count twice there. An operation is one record statement plus
 * what the vault's own gate reads (the key binding and the kept verdict on its authorization).
 */
function countedVault(vault: Vault, report: Record<string, number>): Vault {
  const add = (name: string, by: number) => { report[name] = (report[name] ?? 0) + by; };
  let running = 0, since = 0;
  const counted = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    add(name, 1); add('vault_trips', 1);
    if (running++ === 0) since = started;
    try { return await run(); } finally {
      add(name + '_ms', Date.now() - started);
      if (--running === 0) add('vault_wall_ms', Date.now() - since);
    }
  };
  return {
    readStored: (a, r) => counted('vault_reads', () => vault.readStored(a, r)),
    livePrefix: (a, r) => counted('vault_lists', () => vault.livePrefix(a, r)),
    page: (a, r, opts) => counted('vault_pages', () => vault.page(a, r, opts)),
    writeGuarded: (a, r, data, cond) => counted('vault_writes', () => vault.writeGuarded(a, r, data, cond)),
    ...(vault.keyAhead ? { keyAhead: (a: string, r: string) => vault.keyAhead!(a, r) } : {}),
    ...(vault.remove ? { remove: (a: string, r: string) => counted('vault_removes', () => vault.remove!(a, r)) } : {}),
  };
}

/** A retained observation receipt: the publication prefix and the receipt's digest, nothing between them. */
const RECEIPT_RESOURCE = /^vault:credential\.publication:0x[0-9a-f]{64}$/;
/** A kept copy of a past head's inventory (credential-status-acts.ts `INVENTORY_PREFIX`). The records it copies stay. */
const INVENTORY_COPY = /^vault:credential\.publication:inventory:[1-9]\d{0,14}:0x[0-9a-f]{64}:\d{4}$/;
const refused = () => Response.json({ error: 'membership_issue_refused' }, { status: 403, headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
const json = (value: unknown) => Response.json(value, { headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });

/**
 * The mailbox challenge as THIS host pins it, for the email row. Three outcomes and no fourth:
 *   none of the four vars            undefined: the row is not issued here (`membership_type_not_issued` at `open`);
 *   all four, for this estate+Home   the verifier bound to the pinned public key, and the pinned audience;
 *   anything else                    `issuer_host_not_configured`: a half-pinned verifier never switches a type on, and
 *                                    a receipt key pinned for another estate or origin is an installation error.
 * The single-use ledger is not bound here: the harness spends a receipt in the issuer vault's own
 * (`estateMembershipHost` hands the row `service.receipts`).
 */
export function hostMailbox(env: MailboxReceiptPinEnv, pins: Pick<EstateIssuerPins, 'estate' | 'homeOrigin'>): EstateIssuerPorts['mailbox'] {
  const named = [env.MAILBOX_RECEIPT_JWK, env.MAILBOX_RECEIPT_ESTATE, env.MAILBOX_RECEIPT_ORIGIN, env.MAILBOX_RECEIPT_AUDIENCE].filter((v) => v !== undefined && v !== '');
  if (!named.length) return undefined;
  const bound = named.length === 4 ? mailboxEvidencePorts(env) : undefined;
  if (!bound?.verifyMailboxReceipt || env.MAILBOX_RECEIPT_ESTATE!.trim() !== pins.estate || bound.origin !== pins.homeOrigin) throw Error('issuer_host_not_configured');
  return { audience: bound.audience, verifyMailboxReceipt: bound.verifyMailboxReceipt };
}

/** A separate switch and pinned AP1 verifier. Missing prerequisites disable
 * only this policy, leaving the deployed member and email paths unchanged. */
export function hostReserved(env: EstateIssuerEnv, pins: EstateIssuerPins): EstateIssuerPorts['reserved'] {
  if (env.RESERVED_ESTATE_MEMBER !== 'v2' || env.ESTATE_ID !== reservedTerms.estate || env.CHAIN_ID !== String(reservedTerms.chainId) ||
      pins.estate !== reservedTerms.estate || pins.chainId !== reservedTerms.chainId ||
      pins.homeOrigin !== reservedTerms.iss || pins.issuer !== reservedTerms.issuer ||
      !env.RPC_URL?.trim() || !env.TOWN_FINALITY || !pins.townEpoch) return undefined;
  return reservedVerifier({ RPC_URL: env.RPC_URL, TOWN_FINALITY: env.TOWN_FINALITY, TOWN_EPOCH: pins.townEpoch });
}

/** The ports an installation's settings give. Throws `issuer_host_not_configured` when a required one is missing. */
export function estateIssuerPorts<E extends EstateIssuerEnv>(env: E, open: OpenIssuerVault<E>, verdicts: VerdictCache, now: () => number = Date.now): EstateIssuerPorts {
  const pins = estateIssuerPins(env.ESTATE_ISSUER_HOST);
  const observerChain = Number(pins.observerId.split(':')[1]);
  if (!env.RPC_URL?.trim() || !env.COMMONS_RPC_URL?.trim()) throw Error('issuer_host_not_configured');
  // Re-authorized at the point of use. A decrypted vault handle is never kept across operations.
  // Kept for this one request: data keys nothing has been sealed with yet, and the unwraps in progress.
  const keys = new FreshKeys();
  const vault: Vault = {
    keyAhead(a, r) { open.keyAhead?.(env, a, r, keys).catch(() => undefined); },
    async readStored(a, r) { return (await open(env, a, r, 'read', keys)).readStored(a, r); },
    async livePrefix(a, r) { return (await open(env, a, r, 'read', keys)).livePrefix(a, r); },
    // One statement, one authorization: for EVERY record under the prefix (`<prefix>*`, which a key binding allows only
    // with a pattern that covers them all), and for the companions' prefix as well.
    async page(a, r, opts) {
      const [vault] = await Promise.all([r, ...(opts?.companion ? [opts.companion] : [])].map((p) => open(env, a, p + '*', 'read', keys)));
      return vault!.page(a, r, opts);
    },
    async writeGuarded(a, r, data, cond) { return (await open(env, a, r, 'write', keys)).writeGuarded(a, r, data, cond); },
    // The two removals this harness makes, each by its own name: a receipt of a public observation (spec 466 L17), and a
    // copy of the inventory of a head that was replaced (L53). Any other resource is refused here, whatever the caller. Authorized as a write of that exact record.
    async remove(a, r) {
      if (!RECEIPT_RESOURCE.test(r) && !INVENTORY_COPY.test(r)) throw Error('issuer_vault_removal_refused');
      const opened = await open(env, a, r, 'write', keys);
      if (typeof opened.remove !== 'function') throw Error('issuer_vault_removal_refused');
      return opened.remove(a, r);
    },
  };
  const sender = env.ISSUER_SENDER;
  const mailbox = hostMailbox(env, pins);
  const reserved = hostReserved(env, pins);
  return {
    pins, now, vault, verdicts, ...(reserved ? { reserved } : {}), ...(mailbox ? { mailbox } : {}),
    town: pinnedChainPort({ chainId: pins.chainId, epoch: pins.townEpoch, rpc: jsonRpc(env.RPC_URL.trim()),
      finality: finalitySource({ binding: env.TOWN_FINALITY, url: env.TOWN_FINALITY_URL }) }),
    commons: pinnedChainPort({ chainId: observerChain, epoch: pins.commonsEpoch, rpc: jsonRpc(env.COMMONS_RPC_URL.trim()),
      finality: finalitySource({ binding: env.COMMONS_FINALITY, url: env.COMMONS_FINALITY_URL }) }),
    observer: env.ISSUER_OBSERVER_URL?.trim() ? issuerObserver(env.ISSUER_OBSERVER_URL) : null,
    accreditation: typeof env.MEMBERSHIP_ACCREDITATION?.resolve === 'function'
      // Invoked on the bound service so Cloudflare RPC keeps its receiver.
      ? { resolve: (question) => env.MEMBERSHIP_ACCREDITATION!.resolve(question) } : null,
    send: typeof sender?.send === 'function'
      ? async (from, call, _what, pin) => {
          if (!pin || (call.value ?? 0n) !== 0n) throw Error('status_submission_invalid');
          const token = env.ISSUER_SENDER_TOKEN?.trim();
          await sender.send({ sender: from, to: call.to, data: call.data, nonce: pin.nonce.toString(), ...(token ? { token } : {}) });
        }
      : null,
  };
}

// One verdict per reading (spec 466 L1). `verdict` is the single slot of the first version: deleted, never read.
const VERDICTS = 'verdicts';
const OLD_VERDICT = 'verdict';
// The proofs of the last two heads (credential-status-acts.ts `ProvenPart`). Rebuilt by the next act if lost.
const PROOFS = 'proven-inventories';
type KeptProof = { head: string; inventory: ProvenInventory };
const PUBLISHED = 'published-status-set';
const PUBLISHED_STATUS = 'published-status';
interface ClockRpc {
  ensure(): Promise<number>;
  soon(): Promise<void>;
  read(): Promise<ClockStatus>;
  verdict(receiptDigest: Hex32): Promise<Verdict | null>;
  proof(head: string, credentialDigest: Hex32, slots: readonly string[]): Promise<ProvenPart | null>;
  published(): Promise<PublishedStatusSet | null>;
  lists(): Promise<ListPublicationStatus | null>;
}

/** The two classes as the Worker exports them. Their methods are the ones documented on the classes below. */
export interface EstateIssuerWorker<E> {
  EstateMembershipHost: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E>;
  IssuerPublicationClock: new (ctx: DurableObjectState, env: E) => DurableObject<E>;
  IssuerPublicStatus: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E>;
  /** From the Worker's own cron: arm the clock of a configured issuer. Nothing happens for an estate without one. */
  ensureClock(env: E): Promise<void>;
  /** From the Worker's default `fetch`, which is the one that is placed: the private host's request, or null. */
  placed(request: Request, env: E, background: (p: Promise<unknown>) => void): Promise<Response> | null;
}

export function estateIssuerWorker<E extends EstateIssuerEnv>(open: OpenIssuerVault<E>, seams: ListPublisherSeams = {}): EstateIssuerWorker<E> {
  const clockOf = (env: E, pins: EstateIssuerPins): ClockRpc | null => {
    const ns = env.ISSUER_CLOCK;
    return ns ? ns.get(ns.idFromName(pins.issuer)) as unknown as ClockRpc : null;
  };

  /** A status change. After an urgent one the clock runs now: it alone publishes lists, and the credential stays valid
   *  to every reader until they are published. If it cannot be woken, its next fixed time does the same. */
  async function changed(issuer: EstateIssuer, clock: ClockRpc | null, command: CredentialStatusCommand, mode: { urgent?: boolean }) {
    const reply = await issuer.change(command, mode);
    if (mode?.urgent === true && clock) await clock.soon().catch(() => console.warn(JSON.stringify({ kind: 'issuer_clock_not_woken' })));
    return reply;
  }

  class IssuerPublicationClock extends DurableObject<E> {
    #clock() {
      const env = this.env, storage = this.ctx.storage;
      const verdicts: VerdictCache = {
        async get(receiptDigest) { return (await storage.get<Verdict[]>(VERDICTS))?.find((v) => v.receiptDigest === receiptDigest) ?? null; },
        // A new reading is kept beside the earlier ones: the journal names the earlier one until this one is confirmed.
        async put(_receiptDigest, verdict) {
          await storage.put(VERDICTS, keepVerdict(await storage.get<Verdict[]>(VERDICTS), verdict, Date.now()));
          await storage.delete(OLD_VERDICT);
        },
      };
      const pins = estateIssuerPins(env.ESTATE_ISSUER_HOST);
      /** One run of the clock: a scheduled tick, or the confirmation run again for it. */
      async function run(words: string[], kind: 'tick' | 'retry'): Promise<ScheduledPublicationReply> {
        // The public lists are published inside the tick, on the clock and never on an issuance. What the publisher
        // did is kept for the operator's status read.
        const publishLists = async (publication: ListPublicationPorts) => {
          const atMs = Date.now();
          try {
            const publisher = listPublisher(env, publication, pins, { get: () => storage.get<PublishedStatusSet>(PUBLISHED), put: (set) => storage.put(PUBLISHED, set) }, Date.now, seams);
            if (publisher) await storage.put(PUBLISHED_STATUS, { atMs, ...(await publisher.run()) } satisfies ListPublicationStatus);
          } catch (e) {
            const error = e instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(e.message) ? e.message : 'lists_not_published';
            await storage.put(PUBLISHED_STATUS, { atMs, state: 'failed', error } satisfies ListPublicationStatus);
            throw Error(error);
          }
        };
        // One line per run for the operator's log (spec 466 L11): the answer, its duration, durations and counts by
        // fixed name, and the fixed words. No address, digest or request value.
        const started = Date.now(), spans: Record<string, number> = {};
        let state: string = 'failed', keeping: Promise<void> = Promise.resolve();
        try {
          const ports = estateIssuerPorts(env, open, verdicts);
          // Kept once per head. A proof too large to store is not kept, and a delivery then makes its own.
          const proven = (head: string, inventory: ProvenInventory) => {
            keeping = keeping.then(async () => {
              const kept = (await storage.get<KeptProof[]>(PROOFS)) ?? [];
              if (!kept.some((p) => p.head === head)) await storage.put(PROOFS, [{ head, inventory }, ...kept].slice(0, MAX_KEPT_INVENTORIES));
            }).catch(() => { words.push('proof_not_kept'); });
          };
          const issuer = composeEstateIssuer({ ...ports, vault: countedVault(ports.vault, spans), publishLists, proven,
            proofKept: async (head) => { await keeping; return ((await storage.get<KeptProof[]>(PROOFS)) ?? []).some((p) => p.head === head); } });
          if (kind === 'tick' && env.ISSUER_ENROLMENT === 'open' && (await issuer.enrol()).state !== 'enrolled') { words.push('enrolment_pending'); return { state: state = 'pending' }; }
          const reply = await logCallTimes('issuer-clock', kind, () => kind === 'tick' ? issuer.tick(words, spans) : issuer.confirmAgain(words, spans));
          state = reply.state;
          return reply;
        } finally { await keeping; console.log(JSON.stringify({ kind: 'issuer_' + kind, state, ms: Date.now() - started, spans, words: [...words] })); }
      }
      return createPublicationClock({
        now: Date.now, everyMs: pins.tickMs,
        storage: { get: (k) => storage.get(k), put: (k, v) => storage.put(k, v), getAlarm: () => storage.getAlarm(), setAlarm: (at) => storage.setAlarm(at) },
        tick: (words) => run(words, 'tick'),
        confirm: (words) => run(words, 'retry'),
      });
    }
    override async alarm(): Promise<void> {
      // A host that is no longer configured stops: no alarm is armed again and nothing is published.
      let clock: ReturnType<typeof createPublicationClock>;
      try { clock = this.#clock(); } catch { return; }
      await clock.alarm();
    }
    /** Arm the alarm if it is not armed. Returns the time of the next tick. */
    async ensure(): Promise<number> { return this.#clock().ensure(); }
    /** Run a tick now, after an urgent change. */
    async soon(): Promise<void> { return this.#clock().soon(); }
    async read(): Promise<ClockStatus> { return this.#clock().read(); }
    /** The public status set the clock last published: bytes any stranger may read. */
    async published(): Promise<PublishedStatusSet | null> { return (await this.ctx.storage.get<PublishedStatusSet>(PUBLISHED)) ?? null; }
    /** What the list publisher did on the last tick, for the operator. */
    async lists(): Promise<ListPublicationStatus | null> { return (await this.ctx.storage.get<ListPublicationStatus>(PUBLISHED_STATUS)) ?? null; }
    /** The verdict the clock kept for this observation, for an issuance in another isolate. */
    async verdict(receiptDigest: Hex32): Promise<Verdict | null> {
      return (await this.ctx.storage.get<Verdict[]>(VERDICTS))?.find((v) => v.receiptDigest === receiptDigest) ?? null;
    }
    /** What a delivery needs of the proof this clock made for exactly this head; null when it has none. */
    async proof(head: string, credentialDigest: Hex32, slots: readonly string[]): Promise<ProvenPart | null> {
      const kept = (await this.ctx.storage.get<KeptProof[]>(PROOFS))?.find((p) => p.head === head);
      return kept ? provenPart(kept.inventory, credentialDigest, slots) : null;
    }
  }

  /** The issuer for a request outside the clock. It can read the clock's verdict and cannot replace it. */
  function issuerFor(env: E, report?: Record<string, number>): { issuer: EstateIssuer; pins: EstateIssuerPins; clock: ClockRpc | null } {
    const pins = estateIssuerPins(env.ESTATE_ISSUER_HOST);
    const clock = clockOf(env, pins);
    const verdicts: VerdictCache = {
      get: async (receiptDigest) => clock ? clock.verdict(receiptDigest) : null,
      put: async () => { /* only the clock keeps a verdict */ },
    };
    const ports = { ...estateIssuerPorts(env, open, verdicts), ...(clock ? { proofs: { read: (...asked: Parameters<ClockRpc['proof']>) => clock.proof(...asked) } } : {}), ...(seams.wait ? { wait: seams.wait } : {}) };
    if (!report) return { issuer: composeEstateIssuer(ports), pins, clock };
    return { issuer: composeEstateIssuer({ ...ports, vault: countedVault(ports.vault, report), request: { report } }), pins, clock };
  }

  /** One request to the private host, wherever it runs. The token decides; the URL and the place it came from do not. */
  async function hostRequest(request: Request, env: E, background: (p: Promise<unknown>) => void): Promise<Response> {
      try {
        const url = new URL(request.url);
        if (url.origin !== ISSUER_HOST_ORIGIN || request.method !== 'POST') return refused();
        const step = /^\/v1\/estate-membership\/(open|record|advance)$/.exec(url.pathname)?.[1];
        const report: Record<string, number> = {};
        const { issuer, pins, clock } = issuerFor(env, step ? report : undefined);
        // First use arms the clock. It also runs from the Worker's cron, so it never depends on an issuance.
        if (clock) background(clock.ensure().catch(() => undefined));
        if (step) {
          // One line per issuance request for the operator's log: the step, the HTTP status, its duration, and
          // durations and counts by fixed name. No member, operation, digest or request value.
          const started = Date.now();
          let status = 0;
          try { const reply = await issuer.endpoint(request); status = reply.status; return reply; }
          finally { console.log(JSON.stringify({ kind: 'issuer_request', step, status, ms: Date.now() - started, spans: report })); }
        }
        // Account-only Email Verified: the issuer's record of it, for the runtime under its own caller token.
        const accountStep = /^\/v1\/account-email\/([a-z]+)$/.exec(url.pathname)?.[1] as AccountEmailStep | undefined;
        if (accountStep) {
          const text = await request.text();
          if (!env.ACCOUNT_EMAIL || !ACCOUNT_EMAIL_STEPS.includes(accountStep) || text.length > 20_000 || ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h)) ||
              !await tokenMatches(/^Bearer ([\w-]{43,128})$/.exec(request.headers.get('authorization') ?? '')?.[1], pins.callerSha256)) return refused();
          const settings = parseAccountEmailSettings(env.ACCOUNT_EMAIL);
          if (settings.issuer !== pins.issuer || settings.chainId !== pins.chainId || settings.estate !== pins.estate || settings.homeOrigin !== pins.homeOrigin) return refused();
          const ports = estateIssuerPorts(env, open, { get: async () => null, put: async () => undefined });
          const store = createAccountEmailStore({ settings, vault: ports.vault, now: () => Math.floor(Date.now() / 1000), receipts: issuer.host.service.receipts,
            mailbox: ports.mailbox && { ...ports.mailbox, origin: pins.homeOrigin } });
          return json({ answer: await store[accountStep](JSON.parse(text)) });
        }
        // The approver's read, for `kept` below when it is handed to the placed handler.
        if (url.pathname === '/v1/estate-approval/kept') {
          if (!await tokenMatches(/^Bearer ([\w-]{43,128})$/.exec(request.headers.get('authorization') ?? '')?.[1], pins.approverSha256)) return refused();
          const text = await request.text();
          if (text.length > 64_000) return refused();
          const { operation } = JSON.parse(text) as { operation: Hex32 };
          return json({ answer: await issuer.host.kept(operation) ?? null });
        }
        const act = /^\/v1\/estate-issuer\/(status|enrol|change)$/.exec(url.pathname)?.[1];
        const token = /^Bearer ([\w-]{43,128})$/.exec(request.headers.get('authorization') ?? '')?.[1];
        if (!act || !await tokenMatches(token, pins.operatorSha256) || ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h))) return refused();
        const text = await request.text();
        if (text.length > 20_000) return refused();
        const body = (text ? JSON.parse(text) : {}) as { command?: CredentialStatusCommand; urgent?: unknown };
        if (act === 'status') return json({ issuer: await issuer.read(), clock: clock ? await clock.read() : null, lists: clock ? await clock.lists() : null });
        if (act === 'enrol') return json(await issuer.enrol());
        if (Object.keys(body).sort().join() !== 'command' && Object.keys(body).sort().join() !== 'command,urgent') return refused();
        return json(await changed(issuer, clock, body.command!, { urgent: body.urgent === true }));
      } catch {
        return refused();
      }
    }

  class EstateMembershipHost extends WorkerEntrypoint<E> {
    /**
     * The runtime's three calls, exactly as its relay carried them (`membershipHarness` in the runtime):
     *   POST https://estate-membership-issuer.internal/v1/estate-membership/{open,record,advance}
     * with the runtime's own caller token, which the harness checks against its pinned SHA-256. And the operator's
     * three, under the operator's token:
     *   POST https://estate-membership-issuer.internal/v1/estate-issuer/{status,enrol,change}
     * Reached by service binding only: this entrypoint has no route, and the Worker's public `fetch` is another export.
     */
    override async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).origin !== ISSUER_HOST_ORIGIN) return refused();   // only this host's own requests are handed on
      return this.env.ISSUER_PLACED ? this.env.ISSUER_PLACED.fetch(request) : hostRequest(request, this.env, (p) => this.ctx.waitUntil(p));
    }

    // ── The same calls as RPC, for a caller that binds the entrypoint and prefers methods. Each takes the caller's
    //    own token last; a wrong token is a throw, and nothing is read before it is checked. ────────────────────────
    async #caller(token: string, pin: (pins: EstateIssuerPins) => string) {
      const made = issuerFor(this.env);
      if (!await tokenMatches(token, pin(made.pins))) throw Error('membership_issue_refused');
      return made;
    }
    async open(proposal: Parameters<EstateIssuer['host']['service']['open']>[0], token: string) {
      return (await this.#caller(token, (p) => p.callerSha256)).issuer.host.service.open(proposal);
    }
    async record(input: { operation: Hex32; credential: string }, token: string) {
      return (await this.#caller(token, (p) => p.callerSha256)).issuer.host.service.record(input);
    }
    async advance(operation: Hex32, token: string) {
      return (await this.#caller(token, (p) => p.callerSha256)).issuer.host.service.advance(operation);
    }
    /** For the independent approver (evidence/estate-approver.ts `readConnection`): the fixed observation and the
     *  evidence it was opened on. Its own token; null once the credential is signed or the evidence has aged out. */
    async #placed(read: 'kept', body: object, token: string): Promise<unknown> {
      const answer = await this.env.ISSUER_PLACED!.fetch(new Request(ISSUER_HOST_ORIGIN + '/v1/estate-approval/' + read, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      if (answer.status !== 200) throw Error('membership_issue_refused');
      return (await answer.json() as { answer: unknown }).answer;
    }
    async kept(operation: Hex32, token: string): Promise<Awaited<ReturnType<EstateIssuer['host']['kept']>>> {
      if (this.env.ISSUER_PLACED) return await this.#placed('kept', { operation }, token) as Awaited<ReturnType<EstateIssuer['host']['kept']>>;
      return (await this.#caller(token, (p) => p.approverSha256)).issuer.host.kept(operation);
    }
    /** The operator's status read: the issuer (enrolled, founded, the schedule's record) and the clock. */
    async read(token: string) {
      const { issuer, clock } = await this.#caller(token, (p) => p.operatorSha256);
      return { issuer: await issuer.read(), clock: clock ? await clock.read() : null, lists: clock ? await clock.lists() : null };
    }
    async enrol(token: string) { return (await this.#caller(token, (p) => p.operatorSha256)).issuer.enrol(); }
    async change(command: CredentialStatusCommand, mode: { urgent?: boolean }, token: string) {
      const { issuer, clock } = await this.#caller(token, (p) => p.operatorSha256);
      return changed(issuer, clock, command, mode);
    }
  }

  /**
   * THE PUBLIC STATUS DOCUMENTS, for the Worker that serves them at the Home's origin (the estate runtime binds this
   * as `ISSUER_PUBLISHED`, `entrypoint = "IssuerPublicStatus"`). Public bytes only, so it takes no token: the kept
   * set, or a refusal. It signs nothing, reads no vault record and calls no service.
   */
  class IssuerPublicStatus extends WorkerEntrypoint<E> {
    override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
    /** `path` is `/status/revision` or `/status/<facetKeyId>/<purpose>/0`. */
    async get(path: string): Promise<ServedStatus> {
      try {
        const pins = estateIssuerPins(this.env.ESTATE_ISSUER_HOST);
        const clock = clockOf(this.env, pins);
        if (typeof path !== 'string' || path.length > 512 || !clock) return { status: 404, body: '{"error":"not_found"}', contentType: 'application/json' };
        return servePublishedStatus(await clock.published(), { issuer: 'eip155:' + pins.chainId + ':' + pins.issuer, homeOrigin: pins.homeOrigin, path, nowMs: Date.now() });
      } catch {
        return { status: 503, body: '{"error":"status_not_published"}', contentType: 'application/json' };
      }
    }
  }

  return {
    EstateMembershipHost, IssuerPublicationClock, IssuerPublicStatus,
    /** For the Worker's default `fetch`: a request to the private host's own origin, or null. No public address has
     *  that origin, so it arrives only over a binding; and the caller's token is checked whoever sends it. */
    placed(request: Request, env: E, background: (p: Promise<unknown>) => void): Promise<Response> | null {
      return env.ISSUER_PLACED && new URL(request.url).origin === ISSUER_HOST_ORIGIN ? hostRequest(request, env, background) : null;
    },
    async ensureClock(env: E): Promise<void> {
      if (!env.ESTATE_ISSUER_HOST || !env.ISSUER_CLOCK) return;
      await clockOf(env, estateIssuerPins(env.ESTATE_ISSUER_HOST))!.ensure();
    },
  };
}
