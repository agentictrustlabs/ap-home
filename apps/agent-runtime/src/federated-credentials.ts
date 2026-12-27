// Spec 462 §5. The person's A2A door hosts this ceremony. Neither a model nor a
// tool receives the address, PIN, connection receipt, proof or credential bytes.
// One CAS record in the person's encrypted vault. An error reading it is never
// interpreted as a missing record. Keep the record name independent of the user.
import type { BadgeType, HeldCredential, JourneyAction, JourneyView, Purchase, Quote, Standing, Display } from '@ap-home/shared/federated-home';
export type { BadgeType, JourneyAction, JourneyView, Quote, Standing } from '@ap-home/shared/federated-home';

export const FEDERATED_HOME = 'credential.federated:home';
export type Offer = { type: BadgeType; format: 'vc+jwt'; credential: string };
export type HomeScope = { subject: string; estate: string; origin: string; audience: string };
export type Connection = { request: string; holder: string; mailboxVersion: string };
export type ReceiptExpected = Connection & Omit<HomeScope, 'subject'> & {
  challenge: string; receiptRef: string; offerRef: string;
};
type Command = {
  operation: 'send' | 'confirm' | 'resume' | 'receipt' | 'offer' | 'registered' | 'enrol' | 'member';
  purpose: 'email.connect' | 'name.register' | 'estate.member';
  connection?: Connection; challenge?: string; reference?: string; operationId?: string;
};
type Confirmed = { state: 'recorded'; receiptRef: string; offerRef: string; delivered?: { receipt: string; credential: string } } | { state: 'pending' | 'refused' };
export interface PrivateIssuers<Proof> {
  send(proof: Proof): Promise<{ state: 'accepted'; challenge: string }>;
  confirm(proof: Proof, challenge: string, code: string): Promise<Confirmed>;
  resume(proof: Proof, challenge: string): Promise<Confirmed>;
  registered(proof: Proof, operationId: string): Promise<{ state: 'recorded'; offerRef: string; delivered?: { credential: string } } | { state: 'pending' | 'refused' }>;
  /** Reserve, sign and enrol this person's member credential (spec 465 §4).
   * The proof is the whole request: the issuer recomputes everything from it. */
  member(proof: Proof): Promise<{ state: 'recorded'; offerRef: string } | { state: 'pending' | 'refused' }>;
  receipt(proof: Proof, reference: string): Promise<string>;
  offer(proof: Proof, reference: string): Promise<Offer>;
}
export interface Expectation extends HomeScope {
  type: BadgeType; offerRef: string; operationId?: string; name?: string;
}
export interface HolderChecks<Proof> {
  // Deposit in the approved private mailbox store. No caller-chosen refs.
  open(email: string, scope: HomeScope, previous?: Connection): Promise<Connection>;
  restartable(scope: HomeScope, connection: Connection): Promise<boolean>;
  // Current session and holder proof of possession, externally signed. No code in this proof.
  // `enrolled` accompanies a proof about a name the person already owns, and a
  // membership accompanies the estate's member attestation.
  proof(scope: HomeScope & Command, enrolled?: Enrolled | Membership): Promise<Proof>;
  receipt(jwt: string, expected: ReceiptExpected): Promise<boolean>;
  // Re-evaluate live accredited grant, issuer key, signed VC, canonical status,
  // subject and definition. Name requires FINAL owner, epoch and cross-chain evidence.
  // Member requires this estate and origin as its claims. It has no chain owner.
  verify(offer: Offer, expected: Expectation): Promise<Standing>;
}
/** Public chain coordinates of one registration, as the naming issuer's
 * `/locate-name` answers and `/enrol-name` accepts (ap-federation spec 464 §3). */
export interface RegistrationWire {
  name: string; registry: string; chainId: number; owner: string; epoch: string; blockNumber: string; blockHash: string;
  transactionHash: string; logIndex: number;
  origin: { originChainId: number; credits: string; bridge: string; originTx: string; originBlockNumber: string;
    originBlockHash: string; paidLogIndex: number; message: string };
}
/** What the holder signs over for a name it already owns. Both ids are
 * functions of the coordinates. The issuer recomputes them from the chain. */
export type Enrolled = { operationId: string; quoteDigest: string; name: string; holder: string };
/** What the holder signs over for the estate's member attestation. The id is
 * `digest({type:'estate.member.v1',subject,estate,origin})`, recomputed at every
 * layer. The handle is saved before the first proof and never changes. */
export type Membership = { operationId: string; holder: string };
export interface NameEnrolments<Proof> {
  /** Null when this subject does not own that name now. */
  /** `standBy`: the name was paid for a moment ago, so wait a few seconds for it to arrive. */
  locate(name: string, scope: HomeScope, standBy?: boolean): Promise<unknown | null>;
  enrol(proof: Proof, registration: RegistrationWire): Promise<{ state: 'enrolled' | 'refused' }>;
  digest(value: object): string;
}
const wireHash = (s: unknown) => operation(s) && !/^0x0+$/.test(s);
const wireAddress = (s: unknown) => typeof s === 'string' && /^0x[a-f0-9]{40}$/.test(s) && !/^0x0+$/.test(s);
const wireCount = (s: unknown) => typeof s === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(s);
const wireIndex = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
/** Accept only the exact shape, for this name, owned by this subject on its own chain. */
export function registrationWire(value: unknown, name: string, subject: string): RegistrationWire {
  const r = value as RegistrationWire, o = r?.origin;
  requireThat(r && typeof r === 'object' && o && typeof o === 'object' &&
    Object.keys(r).sort().join(' ') === 'blockHash blockNumber chainId epoch logIndex name origin owner registry transactionHash' &&
    Object.keys(o).sort().join(' ') === 'bridge credits message originBlockHash originBlockNumber originChainId originTx paidLogIndex' &&
    r.name === name && namePattern.test(name) && [r.owner, r.registry, o.credits, o.bridge].every(wireAddress) &&
    [r.blockHash, r.transactionHash, o.originTx, o.originBlockHash, o.message].every(wireHash) &&
    [r.epoch, r.blockNumber, o.originBlockNumber].every(wireCount) &&
    [r.chainId, r.logIndex, o.originChainId, o.paidLogIndex].every(wireIndex) &&
    r.chainId !== o.originChainId && subject === 'eip155:' + o.originChainId + ':' + r.owner);
  return structuredClone(r);
}
export function enrolmentIds(digest: (value: object) => string, r: RegistrationWire) {
  return {
    operationId: digest({ type: 'name.enrolment.v1',
      commons: { chainId: r.chainId, registry: r.registry, transactionHash: r.transactionHash, logIndex: r.logIndex },
      origin: { chainId: r.origin.originChainId, transactionHash: r.origin.originTx, paidLogIndex: r.origin.paidLogIndex } }),
    quoteDigest: digest({ type: 'name.enrolment.quote.v1', name: r.name, owner: r.owner, epoch: r.epoch, message: r.origin.message }),
  };
}
type Settlement = { state: 'settled' | 'pending' | 'disputed'; operationId: string };
export interface ProtectedNaming {
  // Immutable, authoritative quote. Recheck registry, chain binding, limits and
  // price on settlement. Validate signed request, consent and scoped verifier
  // authority *before* reading a credential for a protected presentation.
  quote(name: string, scope: HomeScope): Promise<Quote>;
  authorized(quote: Quote, request: Predicate): Promise<boolean>;
  // The holder-side presenter proves only the predicate. Never send a JWT to a sponsor.
  present(offer: Offer, quote: Quote, request: Predicate): Promise<string>;
  // Atomic and idempotent by operationId. Only reconcile may follow uncertainty.
  settle(quote: Quote, proof: string): Promise<Settlement>;
  reconcile(quote: Quote): Promise<Settlement>;
}
type Predicate = { purpose: 'name.register'; claim: 'mailboxVerified'; audience: string; retention: 'none' };
export interface JourneyOptions<Proof> extends HomeScope {
  vault: {
    read(type: string): Promise<unknown | null>;
    write(type: string, data: unknown): Promise<void>;
  };
  issuers: PrivateIssuers<Proof>; checks: HolderChecks<Proof>;
  sponsorship?: ProtectedNaming; now?: () => number;
  /** Present when this Home may enrol an owned name. Exclusive with `sponsorship` per record. */
  enrolments?: NameEnrolments<Proof>;
  /** Present when this estate offers `EstateMember`. The digest is the one used for name ids. */
  members?: { digest(value: object): string };
  /** A fresh opaque reference. The default draws 32 random bytes. */
  reference?: () => string;
}
type Badge = { offerRef: string; held?: Offer; declined?: true };
/** The end of a vc+jwt credential's validity as an ISO time, from `validUntil` or `exp`; undefined when it states none
 *  that can be read. Called only for a credential the holder's verifier has just accepted. */
export function credentialEnd(jwt: string | undefined): string | undefined {
  try {
    const part = jwt?.split('.')[1];
    if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
    const claims = JSON.parse(text) as { validUntil?: unknown; exp?: unknown };
    const at = typeof claims.validUntil === 'string' ? Date.parse(claims.validUntil)
      : Number.isSafeInteger(claims.exp) ? (claims.exp as number) * 1000 : NaN;
    return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : undefined;
  } catch { return undefined; }
}
type Delivery = Connection & { challenge: string; retryAt?: number; receiptRef?: string; receiptExpiresBy?: number; linked?: boolean };
type Enrolment = Enrolled & { state: 'located' | 'enrolled' | 'refused'; registration: RegistrationWire };
type RecordV1 = {
  type: 'ap.home-federated-credentials.v1'; revision: number; subject: string; estate: string; audience: string;
  origin: string; connection?: Delivery; purchase?: Purchase; EmailVerified?: Badge; NameRegistered?: Badge;
  enrolment?: Enrolment; EstateMember?: Badge; membership?: Membership;
};
const opaque = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{22,128}$/.test(s);
const account = (s: unknown): s is string => typeof s === 'string' && /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(s);
const operation = (s: unknown): s is string => typeof s === 'string' && /^0x[a-f0-9]{64}$/.test(s);
const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/;
function requireThat(condition: unknown): asserts condition {
  if (!condition) throw new Error('credential_action_refused');
}
function mailbox(c: Connection): Connection {
  requireThat(opaque(c.request) && opaque(c.holder) && opaque(c.mailboxVersion) &&
    new Set([c.request, c.holder, c.mailboxVersion]).size === 3);
  return { request: c.request, holder: c.holder, mailboxVersion: c.mailboxVersion };
}
function exact(body: object, keys: string[]) {
  requireThat(Object.keys(body).length === keys.length && keys.every(k => Object.hasOwn(body, k)));
}
function safeQuote(q: Quote, name: string, subject: string, now: number): Quote {
  requireThat(operation(q.operationId) && q.subject === subject && q.name === name && namePattern.test(name) &&
    /^[1-9]\d{0,77}$/.test(q.price) && account(q.payer) && account(q.beneficiary) && account(q.audience) &&
    Number.isSafeInteger(q.expiresAt) && q.expiresAt > now && /^[A-Za-z0-9_.:-]{1,128}$/.test(q.rule));
  const { operationId, price, payer, beneficiary, audience, rule, expiresAt } = q;
  return { operationId, subject, name, price, payer, beneficiary, audience, rule, expiresAt };
}

export function createHomeCredentialJourney<Proof>(o: JourneyOptions<Proof>) {
  const { subject, estate, origin, audience, issuers, checks, vault, sponsorship, enrolments, members } = o;
  const reference = o.reference ?? (() => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  const scope = { subject, estate, origin, audience };
  const now = o.now ?? Date.now;
  requireThat(account(subject) && /^0x[0-9a-f]{40}$/.test(audience) && /^[a-z][a-z0-9-]{1,62}$/.test(estate) &&
    new URL(origin).origin === origin && origin.startsWith('https://'));
  async function act(input: JourneyAction): Promise<JourneyView> {
    // A name is looked up while the vault is read: neither needs the other, and the answer is public.
    const locating = input.action === 'enrol' && enrolments && typeof input.name === 'string' && namePattern.test(input.name)
      ? { name: input.name, found: enrolments.locate(input.name, scope, input.justClaimed === true) } : undefined;
    locating?.found.catch(() => undefined);
    const record = await vault.read(FEDERATED_HOME) as RecordV1 | null;
    requireThat(record === null || (record.type === 'ap.home-federated-credentials.v1' && record.subject === subject &&
      record.estate === estate && record.audience === audience && record.origin === origin &&
      Number.isSafeInteger(record.revision) && record.revision >= 1));
    const data: RecordV1 = record === null
      ? { ...scope, type: 'ap.home-federated-credentials.v1', revision: 0 } : structuredClone(record);
    // Set once a write of this action was started. A write that may have
    // reached the vault is never followed by a second, older one.
    let wrote = false;
    const save = async () => {
      data.revision++;
      wrote = true;
      await vault.write(FEDERATED_HOME, structuredClone(data));
    };
    // Save what a proof is about while that proof is made. The issuer hears nothing until BOTH are done, so a step is
    // still saved before anyone is asked for it (Ring 0 spec 466 L22). Both are waited for even when one fails: a
    // write must not be left running behind an answer.
    const savedWhile = async <T>(make: () => Promise<T>): Promise<T> => {
      const saving = save();
      const [saved, made] = await Promise.allSettled([saving, make()]);
      if (saved.status === 'rejected') throw saved.reason;
      if (made.status === 'rejected') throw made.reason;
      return made.value;
    };
    const enrolled = (e: Enrolment | undefined): Enrolled => {
      requireThat(e && operation(e.operationId) && operation(e.quoteDigest) && namePattern.test(e.name) && opaque(e.holder));
      const { operationId, quoteDigest, name, holder } = e;
      return { operationId, quoteDigest, name, holder };
    };
    const named = () => {
      if (data.purchase) return { operationId: data.purchase.quote.operationId, name: data.purchase.quote.name };
      const { operationId, name } = enrolled(data.enrolment);
      return { operationId, name };
    };
    // The member operation is a function of this scope. A stored value is only compared.
    const membership = (): Membership => {
      const m = data.membership;
      requireThat(members && m && Object.keys(m).sort().join(' ') === 'holder operationId' && operation(m.operationId) &&
        m.operationId === members.digest({ type: 'estate.member.v1', subject, estate, origin }) &&
        opaque(m.holder) && m.holder !== m.operationId);
      return { operationId: m.operationId, holder: m.holder };
    };
    const proof = async (type: BadgeType, command: Omit<Command, 'purpose' | 'connection' | 'operationId'>) => {
      requireThat(type === 'EmailVerified' || type === 'NameRegistered' || type === 'EstateMember');
      if (type === 'EstateMember') {
        const member = membership();
        const p = await checks.proof({ ...scope, ...command, purpose: 'estate.member', operationId: member.operationId }, member);
        requireThat(!!p);
        return p;
      }
      // A name is either bought through the sponsor or enrolled as already owned.
      const owned = type === 'NameRegistered' && !data.purchase ? enrolled(data.enrolment) : undefined;
      const p = await checks.proof({ ...scope, ...command, ...(type === 'EmailVerified'
        ? { purpose: 'email.connect', connection: mailbox(data.connection!) }
        : { purpose: 'name.register', operationId: owned ? owned.operationId : data.purchase!.quote.operationId }) }, owned);
      requireThat(!!p);
      return p;
    };
    const standing = async (type: BadgeType, badge: Badge, offer: Offer): Promise<Standing> => {
      if (offer.type !== type || offer.format !== 'vc+jwt' || typeof offer.credential !== 'string' || !offer.credential || offer.credential.length > 48_000 ||
          !opaque(badge.offerRef)) return 'unknown';
      const result = await checks.verify(offer, { ...scope, type, offerRef: badge.offerRef,
        ...(type === 'NameRegistered' ? named() : {})
      }).catch(() => 'unknown' as const);
      return result === 'valid' || result === 'suspended' || result === 'revoked' ? result : 'unknown';
    };
    // Verification is local to this action. Every subsequent read checks live
    // standing again, including a retry after the vault committed the change.
    let verified: BadgeType | undefined;
    // The receipt and credential the issuer returned with this action's own
    // confirmation. Held in memory for this action only and checked exactly
    // like the separately read ones: the receipt against the exact binding,
    // the credential by the independent verifier. Never stored unverified.
    let delivered: { receipt: string; credential: string } | undefined;
    // The same for a name: what the issuer returned with this action's own registration.
    let deliveredName: string | undefined;
    const hold = async (type: BadgeType, badge: Badge) => {
      requireThat(opaque(badge.offerRef) && !badge.declined);
      // The issuer's member references begin with `b`. No other type's does.
      requireThat(type !== 'EstateMember' || (!!members && badge.offerRef.startsWith('b')));
      const offer = badge.held ?? (type === 'EmailVerified' && delivered
        ? { type, format: 'vc+jwt' as const, credential: delivered.credential }
        : type === 'NameRegistered' && deliveredName ? { type, format: 'vc+jwt' as const, credential: deliveredName }
        : await issuers.offer(await proof(type, { operation: 'offer', reference: badge.offerRef }), badge.offerRef));
      requireThat(await standing(type, badge, offer) === 'valid');
      badge.held ??= { type, format: 'vc+jwt', credential: offer.credential };
      verified = type;
    };
    // Save a new offer, and keep its credential now when it verifies. Otherwise it stays offered and `accept` finishes
    // it: the issuer's published status may not include it yet.
    const keep = async (type: BadgeType, badge: Badge) => {
      if (await savedWhile(() => hold(type, badge).then(() => true, () => false))) await save();
    };
    const display = async (type: BadgeType): Promise<Display> => {
      const b = data[type];
      if (!b || b.declined) return b?.declined ? 'declined' : 'none';
      if (verified === type) return 'valid';
      return b.held ? standing(type, b, b.held) : 'offered';
    };
    const c = data.connection;
    const canRestart = async () => {
      const pending = data.connection, badge = data.EmailVerified;
      if (!pending || !opaque(pending.challenge) || pending.linked !== undefined) return false;
      if (pending.receiptRef === undefined ? badge !== undefined :
        !opaque(pending.receiptRef) || !badge || !opaque(badge.offerRef) || badge.declined !== undefined || badge.held !== undefined)
        return false;
      // Even legacy checkpoints without dates have exact immutable refs. A
      // failed probe or an expired OTP alone cannot invalidate a usable offer.
      try { return await checks.restartable(scope, mailbox(pending)) === true; }
      catch { return false; }
    };
    const setConnection = async (action: 'connect' | 'connect-and-save' | 'disconnect') => {
      const badge = data.EmailVerified;
      requireThat(c && opaque(c.receiptRef) && opaque(c.challenge) && badge && opaque(badge.offerRef));
      requireThat(c.linked === undefined || typeof c.linked === 'boolean');
      const link = action !== 'disconnect';
      const accept = action === 'connect-and-save';
      requireThat(!accept || !badge.declined);
      if (c.linked === link && (!accept || badge.held)) return;
      const receiptChecked = async () => {
        if (!(link && c.linked === undefined)) return;
        const jwt = delivered?.receipt ??
          await issuers.receipt(await proof('EmailVerified', { operation: 'receipt', reference: c.receiptRef! }), c.receiptRef!);
        const expected = { ...mailbox(c), origin, estate, audience, challenge: c.challenge,
          receiptRef: c.receiptRef!, offerRef: badge.offerRef };
        requireThat(await checks.receipt(jwt, expected) === true);
      };
      // Only an explicit connection action may link the mailbox. Stage both
      // decisions before the single revision-checked holder vault write.
      requireThat(link || c.linked !== undefined);
      // The receipt and the credential are separate documents with separate
      // verifiers. Both must pass before anything is staged for the write.
      if (delivered) await Promise.all([receiptChecked(), accept ? hold('EmailVerified', badge) : undefined]);
      else {
        await receiptChecked();
        if (accept) await hold('EmailVerified', badge);
      }
      c.linked = link;
      await save();
    };
    const purchase = data.purchase;
    let challengeSaved = false;
    switch (input.action) {
      case 'status':
        exact(input, ['action']);
        break;
      case 'resend':
      case 'restart':
      case 'send': {
        const restart = input.action === 'restart';
        if (restart) requireThat(c && await canRestart());
        else requireThat(!c?.receiptRef);
        let refs: Connection;
        if (input.action === 'send' || input.action === 'restart') {
          exact(input, ['action', 'email']);
          requireThat(typeof input.email === 'string' && input.email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email));
          refs = mailbox(await checks.open(input.email, scope, restart ? mailbox(c!) : undefined));
          if (restart) requireThat(c && refs.request !== c.request && refs.holder !== c.holder && refs.mailboxVersion !== c.mailboxVersion);
        } else {
          exact(input, ['action']);
          requireThat(c);
          refs = mailbox(c);
        }
        // The issuer intentionally returns an opaque handle even for a
        // suppressed send. Keep the working challenge during its cooldown,
        // including retries from another tab. A corrected mailbox gets new refs.
        if (c && c.request === refs.request && c.mailboxVersion === refs.mailboxVersion &&
            c.holder === refs.holder && c.retryAt !== undefined && now() < c.retryAt) break;
        data.connection = { ...refs, challenge: '' };
        const sent = await issuers.send(await proof('EmailVerified', { operation: 'send' }));
        requireThat(sent.state === 'accepted' && opaque(sent.challenge));
        if (restart) delete data.EmailVerified;
        data.connection.challenge = sent.challenge;
        data.connection.retryAt = now() + 30_000;
        await save();
        challengeSaved = true;
        break;
      }
      case 'confirm':
      case 'confirm-and-save':
      case 'resume': {
        const confirming = input.action === 'confirm' || input.action === 'confirm-and-save';
        exact(input, confirming ? ['action', 'code'] : ['action']);
        requireThat(c && opaque(c.challenge));
        if (confirming) requireThat(typeof input.code === 'string' && /^\d{8}$/.test(input.code));
        // A late retry can observe the saved result but cannot consent to an
        // existing offer, reverse a decline, or reconnect after a disconnect.
        if (c.receiptRef !== undefined) {
          requireThat(input.action !== 'confirm' && opaque(c.receiptRef) && opaque(data.EmailVerified?.offerRef));
          break;
        }
        requireThat(!data.EmailVerified && c.linked === undefined);
        const operation = confirming ? 'confirm' : 'resume';
        const p = await proof('EmailVerified', { operation, challenge: c.challenge });
        const confirmed = confirming
          ? await issuers.confirm(p, c.challenge, input.code) : await issuers.resume(p, c.challenge);
        requireThat(confirmed.state === 'recorded' && opaque(confirmed.offerRef) && opaque(confirmed.receiptRef));
        const made = confirmed.delivered;
        if (made !== undefined) {
          requireThat(made && typeof made === 'object' && Object.keys(made).sort().join() === 'credential,receipt' &&
            [made.receipt, made.credential].every(jwt => typeof jwt === 'string' && jwt.length <= 48_000 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)));
          delivered = { receipt: made.receipt, credential: made.credential };
        }
        c.receiptRef = confirmed.receiptRef;
        // The issuer clocks the signed receipt from its observation and rounds
        // exp down to seconds. A delayed resume can only shorten this window.
        c.receiptExpiresBy = Math.floor(now() / 1000) * 1000 + 300_000;
        delete c.retryAt;
        data.EmailVerified = { offerRef: confirmed.offerRef };
        // Persist the exact offer first. If the second step fails, it can be
        // retried explicitly without a new code. Both writes check the revision.
        // When the issuer delivered both documents with its answer, checking
        // them asks the issuer for nothing. They are checked first, and the
        // references, the connection and the verified credential go to the
        // vault in one write. If a document is refused, only the references
        // are written, exactly the checkpoint an explicit retry needs. If the
        // one write is lost, the person resumes without a new code, as after
        // a lost checkpoint. Without delivered documents nothing is read from
        // the issuer until the checkpoint is acknowledged.
        if (input.action === 'confirm-and-save' && delivered) {
          const checkpoint = structuredClone(data);
          try { await setConnection('connect-and-save'); }
          catch (refused) {
            if (!wrote) {
              checkpoint.revision++;
              await vault.write(FEDERATED_HOME, checkpoint);
            }
            throw refused;
          }
          break;
        }
        await save();
        if (input.action === 'confirm-and-save') await setConnection('connect-and-save');
        break;
      }
      case 'connect':
      case 'connect-and-save':
      case 'disconnect': {
        exact(input, ['action']);
        await setConnection(input.action);
        break;
      }
      case 'accept':
      case 'decline': {
        exact(input, ['action', 'type']);
        const { type } = input;
        requireThat(type === 'EmailVerified' || type === 'NameRegistered' || (type === 'EstateMember' && !!members));
        const badge = data[type];
        requireThat(badge && opaque(badge.offerRef) && !badge.declined);
        if (badge.held && input.action === 'accept') break;
        requireThat(!badge.held);
        if (input.action === 'decline') badge.declined = true;
        else await hold(type, badge);
        await save();
        break;
      }
      case 'quote': {
        exact(input, ['action', 'name']);
        requireThat(sponsorship && !data.enrolment && (!purchase || purchase.state === 'quoted') && typeof input.name === 'string' &&
          namePattern.test(input.name));
        const quote = safeQuote(await sponsorship.quote(input.name, scope), input.name, subject, now());
        data.purchase = { state: 'quoted', quote };
        await save();
        break;
      }
      case 'purchase':
      case 'reconcile': {
        requireThat(sponsorship && purchase);
        const q = purchase.quote;
        let outcome: Settlement;
        if (input.action === 'purchase') {
          exact(input, ['action', 'operationId', 'consent']);
          requireThat(input.consent === true && input.operationId === q.operationId && purchase.state === 'quoted');
          safeQuote(q, q.name, subject, now());
          const request = { purpose: 'name.register', audience: q.audience, claim: 'mailboxVerified', retention: 'none' } as const;
          requireThat(await sponsorship.authorized(q, request) === true);
          const badge = data.EmailVerified;
          requireThat(badge?.held && await standing('EmailVerified', badge, badge.held) === 'valid');
          const evidence = await sponsorship.present(badge.held, q, request);
          requireThat(typeof evidence === 'string' && evidence.length > 0 && evidence !== badge.held.credential && q.expiresAt > now());
          purchase.state = 'pending';
          await save();
          outcome = await sponsorship.settle(q, evidence);
        } else {
          exact(input, ['action']);
          if (data.NameRegistered) break;
          requireThat(purchase.state === 'pending' || purchase.state === 'settled');
          outcome = await sponsorship.reconcile(q);
        }
        requireThat(outcome.operationId === q.operationId && ['settled', 'pending', 'disputed'].includes(outcome.state));
        purchase.state = outcome.state;
        await save();
        if (purchase.state === 'settled') {
          const result = await issuers.registered(await proof('NameRegistered', { operation: 'registered', reference: q.operationId }), q.operationId);
          if (result.state === 'pending') break;
          if (result.state === 'refused') purchase.state = 'disputed';
          else {
            requireThat(result.state === 'recorded' && opaque(result.offerRef));
            data.NameRegistered = { offerRef: result.offerRef };
          }
          await save();
        }
        break;
      }
      case 'enrol': {
        // A name this person already owns (ap-federation spec 464). Each step
        // is saved before the next, so a retry resumes and never repeats one.
        exact(input, input.justClaimed === true ? ['action', 'justClaimed', 'name'] : ['action', 'name']);
        requireThat(enrolments && !purchase && typeof input.name === 'string' && namePattern.test(input.name));
        let e = data.enrolment;
        let unsaved = false;
        // Another name may replace one that never reached the issuer or was refused.
        requireThat(!e || e.name === input.name || (!data.NameRegistered && e.state !== 'enrolled'));
        if (data.NameRegistered) break;
        if (!e || e.name !== input.name || e.state === 'refused') {
          const found = await (locating?.name === input.name ? locating.found : enrolments.locate(input.name, scope, input.justClaimed === true));
          if (found === null) throw new Error('name_not_owned');
          const registration = registrationWire(found, input.name, subject);
          const ids = enrolmentIds(enrolments.digest, registration);
          requireThat(operation(ids.operationId) && operation(ids.quoteDigest) && ids.operationId !== ids.quoteDigest);
          // The issuer's reservation for this registration names the holder
          // handle of the first proof. A retry of the same registration keeps
          // that handle, or the issuer could never finish what it reserved.
          const kept = e && e.name === input.name && e.operationId === ids.operationId && e.quoteDigest === ids.quoteDigest &&
            opaque(e.holder) ? e.holder : reference();
          e = data.enrolment = { ...ids, name: input.name, holder: kept, state: 'located', registration };
          requireThat(opaque(e.holder));
          unsaved = true;
        }
        const about = e.operationId;
        const nameProof = (step: 'enrol' | 'registered') => proof('NameRegistered', { operation: step, reference: about });
        let ready: Proof;
        if (e.state === 'located') {
          // Both proofs name the same registration and holder, so they are made together, while those are saved.
          const make = () => Promise.all([nameProof('enrol'), nameProof('registered')]);
          const [enrolProof, registeredProof] = await (unsaved ? savedWhile(make) : make());
          const result = await enrolments.enrol(enrolProof, structuredClone(e.registration));
          requireThat(result.state === 'enrolled' || result.state === 'refused');
          e.state = result.state;
          if (e.state === 'refused') { await save(); break; }
          ready = registeredProof;
          unsaved = true;
        } else { ready = await nameProof('registered'); unsaved = false; }
        // `enrolled` is a note, not a step the issuer depends on: a retry from `located` enrols the same registration
        // again and gets the same answer. So it is saved while the issuer works.
        const ask = () => issuers.registered(ready, about);
        const result = await (unsaved ? savedWhile(ask) : ask());
        if (result.state === 'pending') break;
        if (result.state === 'refused') e.state = 'refused';
        else {
          requireThat(result.state === 'recorded' && opaque(result.offerRef));
          const made = result.delivered;
          if (made !== undefined) {
            requireThat(made && typeof made === 'object' && Object.keys(made).join() === 'credential' &&
              typeof made.credential === 'string' && made.credential.length <= 48_000 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(made.credential));
            deliveredName = made.credential;
          }
          data.NameRegistered = { offerRef: result.offerRef };
          await keep('NameRegistered', data.NameRegistered);
          break;
        }
        await save();
        break;
      }
      case 'join': {
        // The estate attests that this person's sign-in controls her agent here
        // (spec 465 §4). Each step is saved before the next, so a retry resumes
        // the same reservation. Where the type is not offered this is a read.
        exact(input, ['action']);
        if (!members) break;
        let badge = data.EstateMember;
        if (badge?.held || badge?.declined) break;
        if (!badge) {
          const operationId = members.digest({ type: 'estate.member.v1', subject, estate, origin });
          requireThat(operation(operationId));
          let fresh = false;
          if (!data.membership) {
            // Saved before the first proof: the issuer's reservation names this handle.
            data.membership = { operationId, holder: reference() };
            membership();
            fresh = true;
          }
          const member = membership();
          const make = () => proof('EstateMember', { operation: 'member', reference: member.operationId });
          const result = await issuers.member(await (fresh ? savedWhile(make) : make()));
          if (result.state === 'pending') break;
          requireThat(result.state === 'recorded' && opaque(result.offerRef) && result.offerRef.startsWith('b') &&
            result.offerRef !== member.operationId && result.offerRef !== member.holder);
          badge = data.EstateMember = { offerRef: result.offerRef };
          await keep('EstateMember', badge);
          break;
        }
        if (await hold('EstateMember', badge).then(() => true, () => false)) await save();
        break;
      }
      default: throw new Error('credential_action_refused');
    }
    const [email, name, member] = await Promise.all([display('EmailVerified'), display('NameRegistered'),
      members ? display('EstateMember') : 'none' as const]);
    // When a credential that verified in this read ends: a date, read from the credential itself. Nothing else leaves.
    const emailValidUntil = email === 'valid' ? credentialEnd(data.EmailVerified?.held?.credential) : undefined;
    const nameValidUntil = name === 'valid' ? credentialEnd(data.NameRegistered?.held?.credential) : undefined;
    // The send proof just established the active mailbox. Probe for expiry
    // on subsequent reads, including a cooldown replay, and before a restart.
    const restartAvailable = !challengeSaved && await canRestart();
    const retryAfterSeconds = Math.ceil(((data.connection?.retryAt ?? 0) - now()) / 1000);
    return { email, name, member, ...(members ? { memberOffered: true as const } : {}), ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {}), connected: data.connection?.linked === true,
      ...(data.connection?.linked === false ? { emailDisconnected: true } : {}),
      ...(restartAvailable ? { emailRestartAvailable: true } : {}),
      ...(data.connection?.linked === undefined && data.connection?.receiptExpiresBy !== undefined &&
        now() >= data.connection.receiptExpiresBy ? { emailReceiptExpired: true } : {}),
      connection: !data.connection ? 'none' : data.connection.receiptRef ? 'verified' : 'code',
      protectedNaming: !!sponsorship, ...(data.purchase ? { purchase: data.purchase } : {}),
      ...(enrolments ? { nameEnrolment: true as const } : {}),
      ...(emailValidUntil ? { emailValidUntil } : {}), ...(nameValidUntil ? { nameValidUntil } : {}),
      ...(data.enrolment ? { enrolment: { name: data.enrolment.name, state: data.NameRegistered ? 'recorded' as const
        : data.enrolment.state === 'refused' ? 'refused' as const : 'pending' as const } } : {}) };
  }
  /**
   * The signed credential itself, for the person it is about to keep or carry to another wallet. The same rule as the
   * estate's own (`exportMembership`): only what verifies as valid now leaves. Nothing is written and nobody is asked
   * for a proof.
   */
  async function exportHeld(command: unknown): Promise<HeldCredential> {
    const { type } = command as { type?: unknown };
    requireThat(Object.keys(command as object).sort().join() === 'action,type' && (type === 'EmailVerified' || type === 'NameRegistered'));
    const record = await vault.read(FEDERATED_HOME) as RecordV1 | null;
    const badge = record?.[type];
    if (!record || record.type !== 'ap.home-federated-credentials.v1' || record.subject !== subject || record.estate !== estate ||
        record.audience !== audience || record.origin !== origin || !badge?.held || badge.declined || badge.held.type !== type ||
        !opaque(badge.offerRef)) throw new Error('not_exportable');
    const about = record.purchase ? { operationId: record.purchase.quote.operationId, name: record.purchase.quote.name }
      : record.enrolment ? { operationId: record.enrolment.operationId, name: record.enrolment.name } : null;
    if (type === 'NameRegistered' && !about) throw new Error('not_exportable');
    const standing = await checks.verify(badge.held, { ...scope, type, offerRef: badge.offerRef, ...(type === 'NameRegistered' ? about! : {}) })
      .catch(() => 'unknown' as const);
    if (standing !== 'valid') throw new Error('not_exportable');
    return { format: 'vc+jwt', mediaType: 'application/vc+jwt', credential: badge.held.credential };
  }
  return { act, exportHeld };
}
