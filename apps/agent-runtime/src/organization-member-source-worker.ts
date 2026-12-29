// Spec 470. Deploy one role per private service. No listener, public route, key, SQL
// record cache or caller-selectable source. A binding crossed between roles fails closed.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { membershipSource, type MembershipSourceEnv } from './organization-member-installation.js';
import type { MembershipDecisionService, MembershipMandateInput } from './organization-member-decisions.js';
import type { MembershipOrder, OrganizationMemberAuthorityPorts } from './organization-member-authority.js';
import type { MembershipConsentPorts } from './organization-member-consent.js';

type Scope = Parameters<OrganizationMemberAuthorityPorts['readSituation']>[0];
type Query = Parameters<OrganizationMemberAuthorityPorts['readAccountSignature']>[0];

export class MembershipChurchReads extends WorkerEntrypoint<MembershipSourceEnv> {
  #checks = membershipSource('church', this.env);
  readRecord(org: string, key: string) { return this.#checks.readRecord(org, key); }
  readApproval(scope: Scope) { return this.#checks.readApproval(scope); }
  readSituation(scope: Scope) { return this.#checks.readSituation(scope); }
  readControl(scope: Scope) { return this.#checks.readControl(scope); }
  readMandate(scope: Scope) { return this.#checks.readMandate(scope); }
  readAccountSignature(query: Query) { return this.#checks.readAccountSignature(query); }
}

export class MembershipHolderReads extends WorkerEntrypoint<MembershipSourceEnv> {
  #checks = membershipSource('holder', this.env);
  confirmControl(...args: Parameters<NonNullable<OrganizationMemberAuthorityPorts['confirmControl']>>) {
    return this.#checks.confirmControl(...args);
  }
  readAuthorization(scope: string) { return this.#checks.readAuthorization(scope); }
  readSituation(scope: Parameters<MembershipConsentPorts['readSituation']>[0]) { return this.#checks.readSituation(scope); }
}

export class MembershipSignerReads extends WorkerEntrypoint<MembershipSourceEnv> {
  #checks = membershipSource('signer', this.env);
  claims(order: MembershipOrder) { return this.#checks.claims(order); }
  readAccountSignature(query: Query) { return this.#checks.readAccountSignature(query); }
}

export class MembershipDecisions extends WorkerEntrypoint<MembershipSourceEnv> implements MembershipDecisionService {
  #checks = membershipSource('decisions', this.env);
  bindMandate(input: MembershipMandateInput) { return this.#checks.bindMandate(input); }
  draft(target: Parameters<MembershipDecisionService['draft']>[0]) { return this.#checks.draft(target); }
  submit(input: Parameters<MembershipDecisionService['submit']>[0]) { return this.#checks.submit(input); }
}
