// Spec 470. Dedicated private Worker module. No public handler. Only the three Home entrypoints below
// are runtime bindings. The operator binds maintenance separately. No browser or caller chooses a DO.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { membershipSql } from './organization-member-sql.js';
import { agreement, pilot, type MemberHolder, type OrganizationMemberAuthority as Authority } from './organization-member-providers.js';
import { createOrganizationMemberAuthority, type MembershipOrder, type OrganizationMemberAuthorityPorts } from './organization-member-authority.js';
import { organizationMemberConsentService, withdrawMembershipConsent, type MembershipConsentPorts } from './organization-member-consent.js';
import { createOrganizationMemberSigner, type MembershipSigningPorts } from './organization-member-signing.js';
import { createMembershipPublisher, type MembershipJob, type MembershipPublisherPorts } from './organization-member-publication.js';

type Published = Extract<ReturnType<ReturnType<typeof createMembershipPublisher>['receipt']>, { state: 'published' }>;
type Ref = Pick<MembershipOrder, 'reservation' | 'bindingDigest'>;
interface Env {
  ORGANIZATION_MEMBER_PILOT: string;
  ORGANIZATION_MEMBER_SCHEDULE: string;
  APPROVALS: DurableObjectNamespace<MembershipApprovalDO>;
  DECISIONS: DurableObjectNamespace<MembershipDecisionDO>;
  SIGNATURES: DurableObjectNamespace<MembershipSigningDO>;
  SCHEDULE: DurableObjectNamespace<MembershipClockDO>;
  CHURCH_READS: Pick<OrganizationMemberAuthorityPorts,
    'readRecord' | 'readApproval' | 'readSituation' | 'readMandate' | 'readControl' | 'readAccountSignature'>;
  HOLDER_READS: Pick<MembershipConsentPorts, 'readAuthorization' | 'readSituation'>;
  HOLDER_OBSERVER: MembershipConsentPorts['evidence'];
  SIGNER_READS: MembershipSigningPorts['accounts'] & Pick<MembershipSigningPorts, 'claims'>;
  ISSUER_CUSTODY: MembershipSigningPorts['custody'];
  ISSUER_STATION: Pick<MembershipSigningPorts, 'allocation' | 'save'> & {
    open(id: Ref, receipt: Published): Promise<{ credential: string; opening: string } | null>;
  };
  PRIVATE_BATCHES: Pick<MembershipPublisherPorts, 'stage' | 'observe' | 'submitOnce'>;
}

const pins = (env: Env) => pilot.parse(JSON.parse(env.ORGANIZATION_MEMBER_PILOT));
const now = () => Math.floor(Date.now() / 1000);
function station(env: Env) {
  const p = pins(env);
  return 'organization-member:' + p.chainId + ':' + p.org;
}
const clockName = (env: Env) => station(env) + ':' + pins(env).agreementDigest;
function requireInstance(ctx: DurableObjectState, ns: Pick<DurableObjectNamespace, 'idFromName'>, name: string) {
  if (!ctx.id.equals(ns.idFromName(name))) throw Error('Membership service instance refused');
  return membershipSql(ctx.storage);
}

export class MembershipDecisionDO extends DurableObject<Env> {
  #sql = requireInstance(this.ctx, this.env.DECISIONS, station(this.env));
  #service = organizationMemberConsentService({
    pilot: this.env.ORGANIZATION_MEMBER_PILOT, sql: this.#sql, now, evidence: this.env.HOLDER_OBSERVER,
    readAuthorization: id => this.env.HOLDER_READS.readAuthorization(id),
    readSituation: s => this.env.HOLDER_READS.readSituation(s),
  });
  prepare(...args: Parameters<MemberHolder['prepare']>) { return this.#service.prepare(...args); }
  consent(id: string) { return this.#service.consent(id); }
  authorized(id: string, situation: string) { return this.#service.consentForSituation(id, situation); }
  claimDeposit(...args: Parameters<MemberHolder['claimDeposit']>) { return this.#service.claimDeposit(...args); }
  withdraw(scope: string, revision: number) { withdrawMembershipConsent(this.#sql, scope, revision); }
}

export class MembershipApprovalDO extends DurableObject<Env> {
  #service = createOrganizationMemberAuthority({
    pilot: this.env.ORGANIZATION_MEMBER_PILOT, now,
    ledger: requireInstance(this.ctx, this.env.APPROVALS, station(this.env)),
    readRecord: (org, key) => this.env.CHURCH_READS.readRecord(org, key),
    readApproval: s => this.env.CHURCH_READS.readApproval(s),
    readSituation: s => this.env.CHURCH_READS.readSituation(s),
    readMandate: s => this.env.CHURCH_READS.readMandate(s),
    readControl: s => this.env.CHURCH_READS.readControl(s),
    readAccountSignature: q => this.env.CHURCH_READS.readAccountSignature(q),
    consent: (id, situation) => this.env.DECISIONS.getByName(station(this.env)).authorized(id, situation),
    publication: async ({ reservation, bindingDigest }) => {
      const ref = { reservation, bindingDigest };
      const r = await this.env.SCHEDULE.getByName(clockName(this.env)).receipt(ref);
      if (!r) return null;
      if (r.state === 'absent') return { state: 'reserved' };
      if (r.state === 'queued') return { state: 'signed' };
      const artifact = await this.env.ISSUER_STATION.open(ref, r);
      return artifact && { credential: artifact.credential, opening: artifact.opening, state: 'published' };
    },
  });
  observe(...args: Parameters<Authority['observe']>) { return this.#service.authority.observe(...args); }
  control(order: MembershipOrder) { return this.#service.authority.control(order); }
  lookup(order: MembershipOrder) { return this.#service.authority.lookup(order); }
  reserve(order: MembershipOrder, nonce: string) { return this.#service.authority.reserve(order, nonce); }
  revalidate(order: MembershipOrder) { return this.#service.revalidate(order); }
  withdraw(scope: string) { this.#service.withdraw(scope); }
}

export class MembershipSigningDO extends DurableObject<Env> {
  #pins = pins(this.env);
  #org = 'eip155:' + this.#pins.chainId + ':' + this.#pins.org;
  #signer = createOrganizationMemberSigner({
    sql: requireInstance(this.ctx, this.env.SIGNATURES, station(this.env)),
    issuer: 'did:pkh:' + this.#org, definitionDigest: this.#pins.definitionDigest,
    agreement: agreement(this.#pins, this.#org), now,
    accounts: this.env.SIGNER_READS, custody: this.env.ISSUER_CUSTODY,
    claims: o => this.env.SIGNER_READS.claims(o),
    revalidate: o => this.env.APPROVALS.getByName(station(this.env)).revalidate(o),
    allocation: i => this.env.ISSUER_STATION.allocation(i),
    save: i => this.env.ISSUER_STATION.save(i),
    enqueue: j => this.env.SCHEDULE.getByName(clockName(this.env)).enqueue(j),
  });
  signOnce(order: MembershipOrder) { return this.#signer.signOnce(order); }
}

export class MembershipClockDO extends DurableObject<Env> {
  #publisher = this.#initialize();
  #initialize() {
    const p = pins(this.env);
    const schedule = JSON.parse(this.env.ORGANIZATION_MEMBER_SCHEDULE);
    if (schedule.agreementDigest !== p.agreementDigest || schedule.maxCredentialDelaySeconds !== p.maxAnchorDelaySeconds)
      throw Error('Unapproved membership schedule');
    return createMembershipPublisher({
      sql: requireInstance(this.ctx, this.env.SCHEDULE, clockName(this.env)), schedule, now,
      setAlarm: at => this.ctx.storage.setAlarm(at),
      stage: d => this.env.PRIVATE_BATCHES.stage(d),
      submitOnce: a => this.env.PRIVATE_BATCHES.submitOnce(a),
      observe: slot => this.env.PRIVATE_BATCHES.observe(slot),
    });
  }
  arm() { return this.#publisher.arm(); }
  enqueue(job: MembershipJob) { return this.#publisher.enqueue(job); }
  receipt(ref: Ref) { return this.#publisher.receipt(ref); }
  override alarm() { return this.#publisher.alarm(); }
}

export class MembershipAuthority extends WorkerEntrypoint<Env> implements Authority {
  get #source() { return this.env.APPROVALS.getByName(station(this.env)); }
  observe(...args: Parameters<Authority['observe']>) { return this.#source.observe(...args); }
  control(order: MembershipOrder) { return this.#source.control(order); }
  lookup(order: MembershipOrder) { return this.#source.lookup(order); }
  reserve(order: MembershipOrder, nonce: string) { return this.#source.reserve(order, nonce); }
  readAccountSignature(...args: Parameters<Authority['readAccountSignature']>) { return this.env.CHURCH_READS.readAccountSignature(...args); }
}

export class MembershipHolder extends WorkerEntrypoint<Env> implements MemberHolder {
  get #source() { return this.env.DECISIONS.getByName(station(this.env)); }
  prepare(...args: Parameters<MemberHolder['prepare']>) { return this.#source.prepare(...args); }
  consent(id: string) { return this.#source.consent(id); }
  claimDeposit(...args: Parameters<MemberHolder['claimDeposit']>) { return this.#source.claimDeposit(...args); }
  readAccountSignature(...args: Parameters<MemberHolder['readAccountSignature']>) { return this.env.HOLDER_OBSERVER.readAccountSignature(...args); }
  issuerTrust(...args: Parameters<MemberHolder['issuerTrust']>) { return this.env.HOLDER_OBSERVER.issuerTrust(...args); }
  standing(...args: Parameters<MemberHolder['standing']>) { return this.env.HOLDER_OBSERVER.standing(...args); }
  issuanceAnchor(...args: Parameters<MemberHolder['issuanceAnchor']>) { return this.env.HOLDER_OBSERVER.issuanceAnchor(...args); }
  status(...args: Parameters<MemberHolder['status']>) { return this.env.HOLDER_OBSERVER.status(...args); }
}

export class MembershipSigner extends WorkerEntrypoint<Env> {
  signOnce(order: MembershipOrder) { return this.env.SIGNATURES.getByName(station(this.env)).signOnce(order); }
}

// The private maintenance binding must be limited to the source(s) that own these decisions.
export class MembershipMaintenance extends WorkerEntrypoint<Env> {
  arm() { return this.env.SCHEDULE.getByName(clockName(this.env)).arm(); }
  withdrawApproval(scope: string) { return this.env.APPROVALS.getByName(station(this.env)).withdraw(scope); }
  withdrawConsent(scope: string, revision: number) {
    return this.env.DECISIONS.getByName(station(this.env)).withdraw(scope, revision);
  }
}
