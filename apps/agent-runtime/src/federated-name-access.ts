// Consent for a proof about a name the person already owns (ap-federation
// spec 464). It runs inside the person's serialized owner object. There is no
// mailbox and no stored delegation on this path: the authority is the actor's
// live custody of the subject, checked on every access. Each consent comes
// from one authenticated Home command and approves exactly one proof.
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import type { Address } from 'viem';
import type { HomeScope } from './federated-credentials.js';
import { issuerIntent, type HolderAuthorization, type HolderIntent, type HolderPrincipal, type HolderProofRequest } from './federated-holder.js';
import type { ActorCredential } from './stands-for.js';

/** What the Home recorded when it located the registration on the chain. */
export interface NameEnrolment { operationId: string; quoteDigest: string; name: string; holder: string }
type Held = { name: string; quoteDigest: string; holder: string; validUntil: number };
type NameIntent = Extract<HolderIntent, { operation: 'proof'; operationId: string }>;
type Ticket = { owner: HolderPrincipal; actor: ActorCredential; consent?: NameConsent };
export type NameAccessRequest =
  | { action: 'session'; actor: ActorCredential; validUntil: number }
  /** The enrolment is what the person's own session just read from her vault.
   * It is public chain coordinates in digest form. The issuer recomputes it
   * from the chain, so a wrong record is refused there and grants nothing. */
  | { action: 'consent'; actor: ActorCredential; validUntil: number; intent: HolderIntent; enrolment: NameEnrolment }
  | { action: 'redeem'; reference: string }
  | { action: 'custody'; owner: HolderPrincipal }
  | { action: 'authorize'; owner: HolderPrincipal; intent: HolderIntent; nonce?: string }
  | { action: 'enrolment'; owner: HolderPrincipal; operationId: string }
  | { action: 'sign' | 'inspect'; proof: HolderProofRequest };
export interface NameAccessPorts {
  /** The account's own custody check. It runs on every access. */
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
  private expectedProof?: string;
  private state: 'issued'|'redeemed'|'authorized'|'signed' = 'issued';
  readonly operationId: string;

  private readonly record: NameEnrolment;
  constructor(intent: HolderIntent, private readonly custodyDigest: string, record: NameEnrolment) {
    check(!Object.hasOwn(intent,'proof') && intent.operation === 'proof' && 'operationId' in intent &&
      intent.action.purpose === 'name.register' && hash(intent.operationId) && hash(custodyDigest));
    check(record && Object.keys(record).sort().join(' ') === 'holder name operationId quoteDigest' &&
      record.operationId === intent.operationId && hash(record.quoteDigest) && opaque(record.holder) &&
      record.holder !== record.operationId && typeof record.name === 'string' &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(record.name));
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
    const canonical = issuerIntent(scope,{...scope,...command,operationId:this.operationId},
      {EmailVerified:'0x'+'0'.repeat(39)+'1',NameRegistered:issuer});
    check(this.intentDigest === digest(canonical));
    const validUntil = owner.validUntil;
    check(validUntil > at && validUntil <= at + 30_000);
    const {intentDigest,custodyDigest:delegationDigest} = this;
    const consentDigest = digest({scope,intentDigest,delegationDigest,validUntil,nonce,
      session:owner.credential,request:this.releaseId});
    const authorization: HolderAuthorization = {decision:'match',intentDigest,delegationDigest,consentDigest,validUntil};
    // One hour is the longest binding the issuer accepts. The proof itself lives 30 seconds.
    this.held = {name:record.name,quoteDigest:record.quoteDigest,holder:record.holder,validUntil:at + 3_000_000};
    const binding = {...scope,operationId:this.operationId,request:this.operationId,name:record.name,
      quoteDigest:record.quoteDigest,holder:record.holder,validUntil:this.held.validUntil};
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

// Only the owner's object calls this, under its serial writer. Tickets are
// random, short-lived and memory-only. Eviction requires a fresh Home check.
export class NameAccess {
  private readonly tickets = new Map<string, Ticket>();

  async run(issuer: string, scope: HomeScope, input: NameAccessRequest, deps: NameAccessPorts, now = Date.now) {
    const account = scope.subject.split(':')[2];
    check(address(account) && address(issuer) && issuer !== account);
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
        ticket.consent = new NameConsent(input.intent,custodyDigest,input.enrolment);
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
    check(input.proof.action.issuer === issuer && input.proof.action.purpose === 'name.register');
    return consent.release(input.action,input.proof,now());
  }
}
