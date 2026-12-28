// Spec 470 §5. Direct PKH pilot. RPC bindings are private services, each under its own grant.
// The runtime never holds an account key or asks the issuer to verify its own delivery.
import { z } from 'zod';
import { boundMembershipAgreement } from '@ap-home/shared/membership-exchange';
import { boundMembershipPins, verifyMembershipControl, type MembershipBoundHolderReader, type MembershipControl } from './organization-member-bound.js';
import type { ClaimDeposit } from './organization-member-vault.js';
import {
  accountDigest, decodeAccountObject,
  type AccountAgreementPins, type AccountExchangePorts,
} from '@agenticprimitives/verifiable-credentials/account';
import type { OrganizationMemberIssuer } from './organization-member-issue.js';
import type { OrganizationMemberRequester } from './organization-member-request.js';
import { organizationRequestDigest, organizationRequestKey } from './organization-member-request.js';
import { organizationMemberConsentSchema, organizationMemberHolder, type OrganizationMemberHolderPorts } from './organization-member-holder.js';
import { membershipAddress, membershipDigest, membershipScope } from './organization-member-profile.js';

type Scope = ReturnType<typeof membershipScope>;
type ApprovalScope = Parameters<OrganizationMemberIssuer['authorize']>[0];
type Order = Parameters<OrganizationMemberIssuer['issueOrResume']>[0];
type Providers = { organizationMemberRequester?: OrganizationMemberRequester; organizationMemberIssuer?: OrganizationMemberIssuer };
type ReadRecord = (owner: string, key: string) => Promise<unknown>;
const seconds = z.int().nonnegative();
const digest = membershipDigest.transform(v => v as `0x${string}`);
const pins = { definitionDigest: digest, policyDigest: digest, agreementDigest: digest };
export const pilot = z.strictObject({
  type: z.literal('ap.organization-member-pilot.v1'), profile: z.literal('ap-account-v1'),
  chainId: z.int().positive(), org: membershipAddress, ...pins,
  termsContext: z.string().min(1).max(256), maxHeadAgeSeconds: seconds.positive(), maxAnchorDelaySeconds: seconds.positive(),
  participants: z.array(digest).min(1).max(32), validFrom: seconds, validUntil: seconds,
  boundHolder: boundMembershipPins.optional(),
}).refine(p => !p.boundHolder || boundMembershipAgreement(p.boundHolder) === p.agreementDigest);
type Pilot = z.output<typeof pilot>;

// A protected service independently resolves the signed approval and the current organization
// situation under its own grant. The roster note read by the harness cannot establish either one.
export const membership = z.strictObject({
  status: z.literal('active'), membershipEpoch: seconds, membershipUntil: seconds,
  admissionDigest: digest, acceptanceDigest: digest, admittedAt: z.iso.datetime(),
});
export const observation = z.strictObject({
  scopeDigest: digest, observedAt: seconds, freshUntil: seconds, situation: membership,
  approval: membership.extend({
    delivery: z.literal('after-publication').optional(),
    ...pins, scopeDigest: digest, controlDigest: digest,
    credentialValidFrom: seconds, credentialValidUntil: seconds, validFrom: seconds, validUntil: seconds,
  }),
});
const reference = z.strictObject({ reservation: digest, bindingDigest: digest });
const state = z.discriminatedUnion('state', [
  reference.extend({ state: z.literal('absent') }),
  reference.extend({ state: z.literal('reserved') }),
  reference.extend({ state: z.literal('signed') }),
  reference.extend({ state: z.literal('published'), credential: z.string().min(1).max(131072), opening: z.string().min(1).max(131072) }),
]);

/** These operations must use the organization's private issuance store. A lost read is not absence. */
export interface OrganizationMemberAuthority {
  observe(scope: ApprovalScope): Promise<z.input<typeof observation> | null>;
  /** Original issuer-created challenge, privately paired with this approved holder response. */
  control(order: Order): Promise<MembershipControl | null>;
  readAccountSignature: AccountExchangePorts['accounts']['readAccountSignature'];
  lookup(order: Order): Promise<z.input<typeof state> | null>;
  /** Compare the current mandate, approval, request, consent and issuer nonce under the same transaction. Persist the
   * binding and only one private status allocation. A losing caller may only reread the winning row. */
  reserve(order: Order, nonce: string): Promise<'reserved' | 'conflict' | 'refused'>;
}
export interface MemberHolder extends Omit<OrganizationMemberHolderPorts, 'now' | 'verifySa' | 'read' | 'create'> {
  claimDeposit: ClaimDeposit;
  /** Authenticates the issuer and collects holder consent. Stable for an identical, active request. */
  prepare(scope: Scope, agreementDigest: string): Promise<{ requestDigest: string } | null>;
}
export interface OrganizationMemberEnv {
  ORGANIZATION_MEMBER_PILOT?: string;
  ORGANIZATION_MEMBER_BOUND_HOLDER?: MembershipBoundHolderReader;
  ORGANIZATION_MEMBER_AUTHORITY?: OrganizationMemberAuthority;
  ORGANIZATION_MEMBER_HOLDER?: MemberHolder;
  /** Separate key-service release gate. Revalidate evidence and use the reserved body exactly once.
   * Reconcile an interrupted signature at the key service before recording its private publication job. */
  ORGANIZATION_MEMBER_SIGNER?: { signOnce(order: Order): Promise<'signed' | 'pending' | 'refused'> };
}

export function agreement(s: Pilot, organization: string): AccountAgreementPins {
  return {
    digest: s.agreementDigest, chainId: s.chainId, termsContext: s.termsContext,
    maxSubjectControlSeconds: 60, clockSkewSeconds: 0,
    maxHeadAgeSeconds: s.maxHeadAgeSeconds, maxAnchorDelaySeconds: s.maxAnchorDelaySeconds,
    definitions: [{ credentialType: 'OrganizationMember', definitionDigest: s.definitionDigest,
      policyDigest: s.policyDigest, claims: ['member', 'organization'],
      acceptsClaims: c => c.organization === organization && c.member === true }],
  };
}

export function organizationMemberProviders(
  env: OrganizationMemberEnv, chainId: number, readRecord: ReadRecord,
  vault: Pick<OrganizationMemberHolderPorts, 'read' | 'create'>, now = () => Math.floor(Date.now() / 1000),
): Providers {
  const { ORGANIZATION_MEMBER_PILOT: setting, ORGANIZATION_MEMBER_AUTHORITY: authority,
    ORGANIZATION_MEMBER_HOLDER: holder, ORGANIZATION_MEMBER_SIGNER: signer } = env;
  if (!setting || !authority || !holder || !signer || new Set<unknown>([authority, holder, signer]).size !== 3) return {};
  let s: Pilot;
  try { s = pilot.parse(JSON.parse(setting)); } catch { return {}; }
  const live = (t: number) => Number.isSafeInteger(t) && s.validFrom <= t && t < s.validUntil;
  if (s.chainId !== chainId || !live(now()) ||
      (s.boundHolder && !env.ORGANIZATION_MEMBER_BOUND_HOLDER?.readBoundHolderSignature)) return {};

  function participant(scope: Scope) {
    const who = membershipAddress.safeParse(scope.subject.split(':').at(-1));
    if (!who.success || who.data === s.org || !live(now())) return null;
    const pinned = membershipScope(chainId, s.org, who.data, s.profile);
    if (Object.entries(pinned).some(([k, v]) => scope[k as keyof Scope] !== v) ||
        !s.participants.includes(accountDigest(pinned))) return null;
    return who.data;
  }

  async function consent(scope: Scope, requestDigest: string) {
    const member = participant(scope);
    if (!member || !membershipDigest.safeParse(requestDigest).success) return null;
    const r = organizationMemberConsentSchema.safeParse(await holder!.consent(requestDigest));
    if (!r.success) return null;
    const c = r.data, t = now();
    if (!live(t) || t < c.validFrom || t >= c.validUntil || c.requestDigest !== requestDigest ||
        c.member !== member || c.org !== s.org || c.profile !== s.profile || c.chainId !== chainId ||
        c.agreementDigest !== s.agreementDigest || c.policyDigest !== s.policyDigest || c.definitionDigest !== s.definitionDigest ||
        c.termsContext !== s.termsContext || c.maxHeadAgeSeconds !== s.maxHeadAgeSeconds ||
        c.maxAnchorDelaySeconds !== s.maxAnchorDelaySeconds) return null;
    return c;
  }

  const requester: OrganizationMemberRequester = {
    async prepareOrResume(scope) {
      if (!participant(scope)) return null;
      const ref = await holder.prepare(scope, s.agreementDigest);
      if (!ref || !await consent(scope, ref.requestDigest)) return null;
      return { scopeDigest: accountDigest(scope), requestDigest: ref.requestDigest };
    },
  };

  const authorize: OrganizationMemberIssuer['authorize'] = async scope => {
    const member = participant(scope);
    if (!member) return null;
    const record = await readRecord(s.org, organizationRequestKey(scope.profile, member));
    if (organizationRequestDigest(record, s.org, member, scope.profile) !== scope.requestDigest) return null;
    const [answer, granted] = await Promise.all([authority.observe(scope), consent(scope, scope.requestDigest)]);
    const q = observation.safeParse(answer);
    if (!q.success || !granted) return null;
    const { situation, approval, observedAt, freshUntil, scopeDigest } = q.data;
    const { membershipEpoch, membershipUntil, admissionDigest, acceptanceDigest } = situation;
    const { credentialValidFrom, credentialValidUntil, controlDigest, agreementDigest, definitionDigest, policyDigest } = approval;
    const t = now();
    if (!live(t) || observedAt > t || t >= freshUntil || freshUntil - observedAt > 60 ||
        approval.validFrom > t || t >= approval.validUntil || scopeDigest !== accountDigest(scope) ||
        approval.scopeDigest !== scopeDigest || situation.admittedAt !== scope.admittedAt ||
        Date.parse(situation.admittedAt) > Math.min(credentialValidFrom, observedAt) * 1000 ||
        Object.entries(situation).some(([k, v]) => approval[k as keyof typeof situation] !== v) ||
        agreementDigest !== s.agreementDigest || definitionDigest !== s.definitionDigest || policyDigest !== s.policyDigest ||
        t < granted.validFrom || t >= granted.validUntil || t < credentialValidFrom || t >= credentialValidUntil ||
        credentialValidFrom < approval.validFrom || credentialValidUntil > membershipUntil) return null;
    return { membershipEpoch, membershipUntil, admissionDigest, acceptanceDigest, scopeDigest,
      approvalDigest: accountDigest(approval), consentDigest: accountDigest(granted),
      controlDigest, agreementDigest, definitionDigest, policyDigest, credentialValidFrom, credentialValidUntil,
      observedAt, freshUntil: Math.min(freshUntil, approval.validUntil, granted.validUntil, s.validUntil) };
  };

  async function lookup(order: Order) {
    const r = state.safeParse(await authority!.lookup(order));
    return r.success && r.data.reservation === order.reservation && r.data.bindingDigest === order.bindingDigest ? r.data : null;
  }

  async function reserve(order: Order) {
    const input = await authority!.control(order);
    if (!input || typeof input.statement !== 'string' || input.statement.length > 131072) return false;
    const { challenge, statement } = input;
    const body = decodeAccountObject(statement);
    if (!body || accountDigest(body) !== order.controlDigest || challenge.issuer !== order.issuer ||
        challenge.subject !== order.subject || challenge.definitionDigest !== s.definitionDigest) return false;
    const verified = await verifyMembershipControl(s, env.ORGANIZATION_MEMBER_BOUND_HOLDER, {
      challenge, statement, wrapper: input.wrapper, agreement: agreement(s, order.organization),
      ports: { now, accounts: { readAccountSignature: q => authority!.readAccountSignature(q) },
        async consumeChallenge(q) {
          if (q.kind !== 'subject-control' || q.nonce !== challenge.nonce || now() >= Math.min(order.freshUntil, challenge.expires)) return { kind: 'refused' };
          const outcome = await authority!.reserve(order, q.nonce);
          return outcome === 'reserved' ? { kind: 'consumed' } : { kind: 'refused' };
        } },
    });
    return verified.result === 'valid';
  }

  const issuer: OrganizationMemberIssuer = {
    now, authorize,
    async issueOrResume(order) {
      const { profile, organization, issuer, subject, credentialType, steward, mandateDigest, requestDigest, admittedAt } = order;
      const liveApproval = await authorize({ profile, organization, issuer, subject, credentialType, steward, mandateDigest, requestDigest, admittedAt });
      if (!liveApproval) return null;
      const { observedAt, freshUntil, ...evidence } = liveApproval;
      const member = participant(order);
      const reservation = accountDigest({ organization, member, membershipEpoch: evidence.membershipEpoch, profile, type: credentialType });
      if (!member || order.reservation !== reservation || order.bindingDigest !== accountDigest({ reservation, evidence }) ||
          Object.entries(evidence).some(([k, v]) => order[k as keyof typeof evidence] !== v)) return null;
      const until = Math.min(freshUntil, order.freshUntil, order.credentialValidUntil);
      const current = () => now() >= observedAt && now() < until;
      const checked = Object.freeze({ ...order, observedAt, freshUntil: until });
      let row = await lookup(checked);
      if (!current() || !row) return null;
      if (row.state === 'absent') {
        if (!await reserve(checked)) return null;
        row = await lookup(checked);
      }
      if (!current() || !row) return null;
      if (row.state === 'reserved') {
        const result = await signer.signOnce(checked);
        if (result === 'pending') return 'pending';
        if (result !== 'signed') return null;
        row = await lookup(checked);
      }
      if (!current() || !row) return null;
      if (row.state === 'signed') return 'pending';
      if (row.state !== 'published') return null;
      return { reservation, bindingDigest: row.bindingDigest, credential: row.credential, opening: row.opening };
    },
    ...organizationMemberHolder({
      now, consent: id => holder.consent(id), readAccountSignature: q => holder.readAccountSignature(q),
      issuerTrust: q => holder.issuerTrust(q), standing: o => holder.standing(o),
      issuanceAnchor: (o, q) => holder.issuanceAnchor(o, q), status: (o, q) => holder.status(o, q),
      read: (m, k) => vault.read(m, k), create: i => vault.create(i),
    }),
  };
  return { organizationMemberRequester: requester, organizationMemberIssuer: issuer };
}
