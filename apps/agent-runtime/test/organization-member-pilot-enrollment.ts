// T23. Keep the pilot's local private storage and mandate fixture. Every decision
// is signed and read back through the same production source as the issuer.
import { expect } from 'vitest';
import type { Hex } from 'viem';
import { accountDigest, type AccountSubjectControlBody } from '@agenticprimitives/verifiable-credentials/account';
import { membershipDecisionDigest, membershipDecisionTypedData } from '@ap-home/shared/membership-decision';
import type { BoundMembershipEnrollment } from '@ap-home/shared/membership-exchange';
import { createPrivateMembershipClient } from '../../home/src/home/private-membership.js';
import { createMembershipSources, type MembershipSourcePorts, type MembershipDecisionRecords } from '../src/organization-member-decisions.js';
import { organizationMemberAction } from '../src/organization-member-session.js';
import type { OrganizationMemberConsent } from '../src/organization-member-holder.js';
import { membershipScope } from '../src/organization-member-profile.js';

type Deployed = { custodyEpoch: number; signTypedData(data: ReturnType<typeof membershipDecisionTypedData>): Promise<Hex> };
type Submission = Parameters<MembershipDecisionRecords['commit']>[0];

export async function pilotEnrollment(i: {
  ports: Omit<MembershipSourcePorts, 'records' | 'readMandate'>;
  church: Deployed; administrator: Deployed; steward: string; mandateDigest: Hex;
  plan: BoundMembershipEnrollment; workshopDid: string; sign(hash: Hex): Promise<Hex>;
  admittedAt: string; challenge: AccountSubjectControlBody; consent: OrganizationMemberConsent;
}): Promise<Pick<ReturnType<typeof createMembershipSources>, 'church' | 'holder'> & {
  situation: { admittedAt: string; status: 'active'; membershipEpoch: number; membershipUntil: number;
    admissionDigest: Hex; acceptanceDigest: Hex };
  request: ReturnType<typeof createPrivateMembershipClient>['consent'];
  approve(): Promise<void>;
}> {
  const { consent, plan, workshopDid, sign, admittedAt, steward, mandateDigest, challenge, ports } = i;
  const { now, pilot, boundHolder } = ports;
  const { org, member, requestDigest, chainId, definitionDigest, policyDigest } = consent;
  const agreementDigest = challenge.agreementDigest, t = now();
  const scope = membershipScope(chainId, org, member, 'ap-account-v1'), id = accountDigest(scope);
  const { issuer, subject: holder, organization } = scope;
  const approvalScope = { ...scope, requestDigest, steward, mandateDigest, admittedAt };
  const scopeDigest = accountDigest(approvalScope);
  const fact = { admittedAt, status: 'active' as const, membershipEpoch: 1, membershipUntil: t + 3600 };
  const message = { purpose: 'admission' as const, signer: org, custodyEpoch: i.church.custodyEpoch,
    chainId, agreementDigest, scopeDigest: id, decision: fact };
  const admission = { ...message, signature: await i.church.signTypedData(membershipDecisionTypedData(message)) };
  const admissionDigest = membershipDecisionDigest(admission);
  const approvals: string[] = [];
  let consented: Submission | undefined, approved: Submission | undefined;
  const records: MembershipDecisionRecords = {
    async situation(key) { return key === id ? { admission, acceptance } : null; },
    async consent(key) {
      return key === id && consented ? { envelope: consented.envelope, challenge: consented.control?.challenge } : null;
    },
    async control(key) { return key === scopeDigest ? consented?.control : null; },
    async approval(key) { return key === scopeDigest ? approved?.envelope : null; },
    async draft(target) {
      if (target.member !== member || target.org !== org) return null;
      if (target.purpose === 'consent') return { scope, challenge, envelope: {
        purpose: 'consent', signer: member, chainId, agreementDigest, scopeDigest: id, custodyEpoch: 0,
        decision: { owner: member, consent, scopeDigest: id, situationDigest: accountDigest(situation) },
      } };
      if (!consented?.control) return null;
      return { scope: approvalScope, envelope: {
        purpose: 'approval', signer: steward, chainId, agreementDigest, scopeDigest, custodyEpoch: i.administrator.custodyEpoch,
        decision: { ...situation, agreementDigest, definitionDigest, policyDigest, scopeDigest,
          controlDigest: accountDigest(JSON.parse(consented.control.statement)), credentialValidFrom: t,
          credentialValidUntil: t + 1800, validFrom: t, validUntil: t + 600 },
      } };
    },
    async commit(submission, deadline) {
      if (deadline <= now()) return null;
      if (submission.envelope.purpose === 'consent' && !consented && submission.control) consented = submission;
      else if (submission.envelope.purpose === 'approval' && consented && !approved) approved = submission;
      else return null;
      return { accepted: true };
    },
  };
  const sources = createMembershipSources({ ...ports, records,
    async readMandate(target) {
      return accountDigest(target) === scopeDigest ? { capability: 'credential.issue', organization, scopeDigest,
        mandateDigest, steward, observedAt: now(), freshUntil: now() + 60 } : null;
    },
  });
  const client = createPrivateMembershipClient({
    holder, issuer, plan, workshopDid, agreementDigest, sign, now,
    async approve(review) { approvals.push(review.purpose); return review.releaseDigest; },
    send: command => organizationMemberAction({
      CHAIN_ID: String(chainId), ORGANIZATION_MEMBER_PILOT: pilot, ORGANIZATION_MEMBER_DECISIONS: sources.decisions,
      ...(boundHolder && { ORGANIZATION_MEMBER_BOUND_HOLDER: boundHolder }),
    }, member, command, async () => { throw Error('Enrollment has no vault grant'); }, now),
  });
  const acceptance = await client.signAcceptance({ ...message, signer: member, purpose: 'acceptance', custodyEpoch: 0,
    decision: { ...fact, admissionDigest } });
  const situation = { ...fact, admissionDigest, acceptanceDigest: membershipDecisionDigest(acceptance) };
  expect((await sources.holder.readSituation(scope))?.situation).toEqual(situation);
  async function request() {
    const ask = await client.consent();
    expect(approvals).toEqual(['acceptance', 'consent']);
    expect((await sources.holder.readAuthorization(id))?.consent.requestDigest).toBe(requestDigest);
    return ask;
  }
  async function approve() {
    const draft = await sources.decisions.draft({ chainId, member, org, signer: steward, purpose: 'approval' });
    if (!draft || 'challenge' in draft) throw Error('Missing steward review');
    const signature = await i.administrator.signTypedData(membershipDecisionTypedData(draft.envelope));
    expect((await sources.decisions.submit({ scope: draft.scope, envelope: { ...draft.envelope, signature } }))?.accepted).toBe(true);
    expect((await sources.church.readApproval(approvalScope))?.scopeDigest).toBe(scopeDigest);
  }
  return { church: sources.church, holder: sources.holder, situation, request, approve };
}
