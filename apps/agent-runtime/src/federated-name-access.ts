// Consent for a proof about a name the person already owns (ap-federation
// spec 464). It runs inside the person's own object. There is no
// mailbox and no stored delegation on this path: the authority is the actor's
// live custody of the subject, checked on every access. Each consent comes
// from one authenticated Home command and approves exactly one proof.
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import type { Address } from 'viem';
import type { HomeScope } from './federated-credentials.js';
import { issuerIntent, memberOperation, type HolderAuthorization, type HolderIntent, type HolderPrincipal, type HolderProofRequest } from './federated-holder.js';
import type { ActorCredential } from './stands-for.js';

/** What the Home recorded when it located the registration on the chain. */
export interface NameEnrolment { operationId: string; quoteDigest: string; name: string; holder: string }
/** What the Home saved before the first member proof (spec 465 §4). The id is
 * a function of the subject, estate and origin, recomputed here. */
export interface Membership { operationId: string; holder: string }
type Held = { name: string; quoteDigest: string; holder: string; validUntil: number };
type HeldMember = { holder: string; validUntil: number };
type NameIntent = Extract<HolderIntent, { operation: 'proof'; operationId: string }>;
type Ticket = { owner: HolderPrincipal; actor: ActorCredential; consent?: NameConsent };
export type NameAccessRequest =
  | { action: 'session'; actor: ActorCredential; validUntil: number }
  /** The enrolment is what the person's own session just read from her vault.
   * It is public chain coordinates in digest form. The issuer recomputes it
   * from the chain, so a wrong record is refused there and grants nothing. */
  | { action: 'consent'; actor: ActorCredential; validUntil: number; intent: HolderIntent; enrolment: NameEnrolment }
  /** The estate attests membership. Custody of the account is the whole evidence. */
  | { action: 'consent'; actor: ActorCredential; validUntil: number; intent: HolderIntent; membership: Membership }
  | { action: 'redeem'; reference: string }
  | { action: 'custody'; owner: HolderPrincipal }
  | { action: 'authorize'; owner: HolderPrincipal; intent: HolderIntent; nonce?: string }
  | { action: 'enrolment'; owner: HolderPrincipal; operationId: string }
  | { action: 'membership'; owner: HolderPrincipal; operationId: string }
  | { action: 'sign' | 'inspect'; proof: HolderProofRequest };
export interface NameAccessPorts {
  /** The account's own custody check. It runs on every access. The owner's object may answer an access after the
   * consent from a positive answer a few seconds old (holder-read-reuse.ts); a consent is always read live. */
  custody(actor: ActorCredential): Promise<boolean>;
  /** A commitment to the custody evidence just checked. Never the evidence. */
  custodyDigest(actor: ActorCredential): string;
}

const address = (x: unknown): x is Address => typeof x === 'string' && /^0x(?!0{40}$)[a-f0-9]{40}$/.test(x);
const hash = (x: unknown): x is string => typeof x === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(x);
const opaque = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{22,128}$/.test(x);
const exact = (a: object, b: object) => Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([k,v]) => Object.hasOwn(b,k) && b[k as keyof typeof b] === v);
function check(value: unknown): asserts value {
  if (!value) throw Error('name_consent_refused');
}

class NameConsent {
  private readonly intentDigest: string;
  private readonly releaseId = crypto.randomUUID();
  private approved?: HolderAuthorization;
  private held?: Held;
  private heldMember?: HeldMember;
  private expectedProof?: string;
  private state: 'issued'|'redeemed'|'authorized'|'signed' = 'issued';
  readonly operationId: string;

  /** Fixed at consent. A consent of one purpose releases no proof of the other. */
  readonly purpose: 'name.register' | 'estate.member';
  private readonly record: NameEnrolment | Membership;
  constructor(intent: HolderIntent, private readonly custodyDigest: string, record: NameEnrolment | Membership, member: boolean) {
    check(!Object.hasOwn(intent,'proof') && intent.operation === 'proof' && 'operationId' in intent &&
      hash(intent.operationId) && hash(custodyDigest) && record && typeof record === 'object');
    if (member) {
      check(intent.action.purpose === 'estate.member' && Object.keys(record).sort().join(' ') === 'holder operationId' &&
        record.operationId === intent.operationId && intent.operationId === memberOperation(intent.scope) &&
        opaque(record.holder) && record.holder !== record.operationId);
      this.purpose = 'estate.member';
    } else {
      const r = record as NameEnrolment;
      check(intent.action.purpose === 'name.register' && Object.keys(r).sort().join(' ') === 'holder name operationId quoteDigest' &&
        r.operationId === intent.operationId && hash(r.quoteDigest) && opaque(r.holder) &&
        r.holder !== r.operationId && typeof r.name === 'string' &&
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(r.name));
      this.purpose = 'name.register';
    }
    this.intentDigest = digest(intent);
    this.operationId = intent.operationId;
    this.record = structuredClone(record);
  }
  redeem() {
    check(this.state === 'issued');
    this.state = 'redeemed';
  }
  checkCustody(current: string) { check(current === this.custodyDigest); }
  get consentDigest() { return this.approved?.consentDigest; }
  get enrolment() { return this.held && structuredClone(this.held); }
  get membership() { return this.heldMember && structuredClone(this.heldMember); }

  authorize(owner: HolderPrincipal, scope: HomeScope, intent: HolderIntent, issuer: string, at: number, nonce?: string) {
    const {record} = this;
    check(this.state === 'redeemed' && intent.operation === 'proof' && 'operationId' in intent &&
      digest(intent) === this.intentDigest && digest(intent.scope) === digest(scope) &&
      nonce && opaque(nonce));
    const action = (intent as NameIntent).action;
    const {issuer: target, ...command} = action;
    check(target === issuer);
    // The canonical intent for this exact command. `EmailVerified` is only a
    // placeholder the name branch never reads.
    check(command.purpose === this.purpose);
    const canonical = issuerIntent(scope,{...scope,...command,operationId:this.operationId},
      {EmailVerified:'0x'+'0'.repeat(39)+'1',
        ...(this.purpose === 'estate.member' ? {EstateMember:issuer} : {NameRegistered:issuer})});
    check(this.intentDigest === digest(canonical));
    const validUntil = owner.validUntil;
    check(validUntil > at && validUntil <= at + 30_000);
    const {intentDigest,custodyDigest:delegationDigest} = this;
    const consentDigest = digest({scope,intentDigest,delegationDigest,validUntil,nonce,
      session:owner.credential,request:this.releaseId});
    const authorization: HolderAuthorization = {decision:'match',intentDigest,delegationDigest,consentDigest,validUntil};
    // One hour is the longest binding the issuer accepts. The proof itself lives 30 seconds.
    let binding: HolderProofRequest['binding'];
    if ('name' in record) {
      this.held = {name:record.name,quoteDigest:record.quoteDigest,holder:record.holder,validUntil:at + 3_000_000};
      binding = {...scope,operationId:this.operationId,request:this.operationId,name:record.name,
        quoteDigest:record.quoteDigest,holder:record.holder,validUntil:this.held.validUntil};
    } else {
      check(this.purpose === 'estate.member' && this.operationId === memberOperation(scope));
      this.heldMember = {holder:record.holder,validUntil:at + 3_000_000};
      binding = {...scope,operationId:this.operationId,request:this.operationId,holder:record.holder,
        validUntil:this.heldMember.validUntil};
    }
    this.expectedProof = digest({action,binding,authorization,expiresAt:validUntil,nonce});
    this.approved = authorization;
    this.state = 'authorized';
    return structuredClone(authorization);
  }

  release(action: 'sign'|'inspect', proof: HolderProofRequest, at: number) {
    // credentialDigestOf omits an envelope's top-level proof member. Accept
    // only the five signed request fields before comparing its digest.
    check(Object.keys(proof).sort().join(' ') === 'action authorization binding expiresAt nonce');
    const proofDigest = digest(proof);
    check(this.expectedProof === proofDigest && at < proof.expiresAt);
    if (action === 'sign') {
      check(this.state === 'authorized');
      this.state = 'signed';
    } else check(action === 'inspect' && this.state === 'signed');
    return {proofDigest,validUntil:proof.expiresAt};
  }
}

// Only the owner's object calls this. Calls overlap: custody is the one wait,
// and everything after it (the expiry, the state it must be in, the state it
// moves to) is one uninterrupted step, so one ticket is still used once. Keep
// it so: no `await` may stand between a state check and its change. Tickets are
// random, short-lived and memory-only. Eviction requires a fresh Home check.
export class NameAccess {
  private readonly tickets = new Map<string, Ticket>();

  /** `memberIssuer` is present only where the estate offers `EstateMember`:
   * the naming issuer's own account, from the installed profile. */
  async run(issuer: string, scope: HomeScope, input: NameAccessRequest, deps: NameAccessPorts, now = Date.now, memberIssuer?: string) {
    const account = scope.subject.split(':')[2];
    check(address(account) && address(issuer) && issuer !== account && (memberIssuer === undefined || memberIssuer === issuer));
    let ticket: Ticket;
    if (input.action === 'consent' || input.action === 'session') {
      check(Number.isSafeInteger(input.validUntil) && input.validUntil > now() && input.validUntil <= now() + 30_000);
      const {subject,estate,origin} = scope;
      ticket = {actor:input.actor,owner:{subject,estate,origin,role:'custody-grade',
        validUntil:input.validUntil,credential:crypto.randomUUID()}};
    } else {
      const current = 'proof' in input
        ? [...this.tickets.values()].find(t => t.consent?.consentDigest &&
            t.consent.consentDigest === input.proof.authorization.consentDigest)
        : this.tickets.get(input.action === 'redeem' ? input.reference : input.owner.credential);
      check(current && (!('owner' in input) || exact(current.owner,input.owner)) &&
        current.owner.subject === scope.subject && current.owner.estate === scope.estate && current.owner.origin === scope.origin);
      ticket = current;
    }
    const live = () => check(ticket.owner.validUntil > now());
    live();
    // Custody is the whole authority here. Check it on every access, and bind
    // a consent to the evidence it was given under.
    check(await deps.custody(ticket.actor) === true);
    live();
    const custodyDigest = deps.custodyDigest(ticket.actor);
    if (input.action === 'session' || input.action === 'consent') {
      for (const [id,t] of this.tickets) if (t.owner.validUntil <= now()) this.tickets.delete(id);
      check(this.tickets.size < 64);
      if (input.action === 'consent') {
        check(exact(scope,input.intent.scope));
        const member = 'membership' in input;
        check(member !== ('enrolment' in input) && (!member || memberIssuer !== undefined));
        ticket.consent = new NameConsent(input.intent,custodyDigest,member ? input.membership : input.enrolment,member);
        this.tickets.set(ticket.owner.credential,ticket);
        return {reference:'home.'+account+'.'+ticket.owner.credential};
      }
      this.tickets.set(ticket.owner.credential,ticket);
      return {owner:ticket.owner};
    }
    const {consent} = ticket;
    consent?.checkCustody(custodyDigest);
    if (input.action === 'custody') return {authorized:true};
    check(consent);
    if (input.action === 'redeem') {
      consent.redeem();
      return {owner:ticket.owner};
    }
    if (input.action === 'authorize') {
      const authorization = consent.authorize(ticket.owner,scope,input.intent,issuer,now(),input.nonce);
      check(authorization.validUntil > now());
      return {authorization};
    }
    if (input.action === 'enrolment') {
      // The holder reads the same record this consent was authorized over.
      const held = consent.enrolment;
      check(held && input.operationId === consent.operationId && held.validUntil > now());
      return {enrolment:held};
    }
    if (input.action === 'membership') {
      const held = consent.membership;
      check(held && consent.purpose === 'estate.member' && input.operationId === consent.operationId && held.validUntil > now());
      return {membership:held};
    }
    check(input.proof.action.issuer === issuer && input.proof.action.purpose === consent.purpose &&
      (consent.purpose === 'name.register' || memberIssuer !== undefined));
    return consent.release(input.action,input.proof,now());
  }
}
