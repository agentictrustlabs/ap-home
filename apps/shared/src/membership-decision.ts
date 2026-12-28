// Spec 470. The same short, closed decision is reviewed in Home and verified by the
// private service. A server-supplied digest can never stand in for the reviewed fields.
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { hashTypedData, type Hex } from 'viem';
import { z } from 'zod';

export interface MembershipDecisionInput {
  chainId: number;
  signer: string;
  custodyEpoch: number;
  purpose: 'admission' | 'acceptance' | 'consent' | 'approval';
  scopeDigest: string;
  agreementDigest: string;
  decision: object;
  releaseDigest?: Hex;
}

function directMembershipDecision(i: MembershipDecisionInput) {
  return {
    domain: { name: 'HomeOrganizationMember', version: '1', chainId: i.chainId, verifyingContract: i.signer as Hex },
    primaryType: 'MembershipDecisionV1',
    types: { MembershipDecisionV1: [
      { name: 'purpose', type: 'string' }, { name: 'scopeDigest', type: 'bytes32' },
      { name: 'agreementDigest', type: 'bytes32' }, { name: 'decisionDigest', type: 'bytes32' },
      { name: 'custodyEpoch', type: 'uint64' },
    ] },
    message: {
      purpose: i.purpose, scopeDigest: i.scopeDigest as Hex, agreementDigest: i.agreementDigest as Hex,
      decisionDigest: accountDigest(i.decision), custodyEpoch: BigInt(i.custodyEpoch),
    },
  } as const;
}
export function membershipDecisionTypedData(i: MembershipDecisionInput) {
  if (Object.hasOwn(i, 'releaseDigest')) throw Error('membership_bound_type_required');
  return directMembershipDecision(i);
}
export function boundMembershipDecisionTypedData(i: MembershipDecisionInput) {
  const direct = directMembershipDecision(i);
  if (i.custodyEpoch !== 0 || (i.purpose !== 'consent' && i.purpose !== 'acceptance') ||
      !digest.safeParse(i.releaseDigest).success) throw Error('membership_release_mismatch');
  return {
    domain: direct.domain, primaryType: 'BoundMembershipDecisionV1',
    types: { BoundMembershipDecisionV1: [
      ...direct.types.MembershipDecisionV1, { name: 'releaseDigest', type: 'bytes32' },
    ] },
    message: { ...direct.message, releaseDigest: i.releaseDigest! },
  } as const;
}
export const membershipDecisionDigest = (i: MembershipDecisionInput) => Object.hasOwn(i, 'releaseDigest')
  ? hashTypedData(boundMembershipDecisionTypedData(i)) : hashTypedData(membershipDecisionTypedData(i));

const digest = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform(v => v as Hex);
const address = z.string().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/);
const time = z.int().min(0).max(253402300799);
const profile = z.literal('ap-account-v1');
const chainId = z.int().positive();
const enrollment = z.strictObject({ profile, credentialType: z.literal('OrganizationMember'),
  organization: z.string(), issuer: z.string(), subject: z.string() });
const scopeDigest = digest, agreementDigest = digest, definitionDigest = digest, policyDigest = digest;
const context = { chainId, signer: address, scopeDigest, agreementDigest, custodyEpoch: z.int().nonnegative() };
const window = { validFrom: time, validUntil: time, definitionDigest, agreementDigest, policyDigest,
  delivery: z.literal('after-publication').optional() };
const consent = z.strictObject({
  scope: enrollment,
  envelope: z.strictObject({ ...context, purpose: z.literal('consent'), decision: z.strictObject({
    owner: address, scopeDigest, situationDigest: digest,
    consent: z.strictObject({
      ...window, profile, requestDigest: digest, org: address, member: address, chainId,
      termsContext: z.string().min(1).max(256), maxHeadAgeSeconds: z.int().positive(),
      maxAnchorDelaySeconds: z.int().positive(), revision: z.int().nonnegative(), status: z.literal('active'),
    }),
  }) }),
  challenge: z.strictObject({ subject: z.string(), issuer: z.string(), definitionDigest, agreementDigest,
    nonce: digest, created: time, expires: time }),
});
const approval = z.strictObject({
  scope: enrollment.extend({ steward: address, mandateDigest: digest, requestDigest: digest, admittedAt: z.iso.datetime() }),
  envelope: z.strictObject({ ...context, purpose: z.literal('approval'), decision: z.strictObject({
    ...window, status: z.literal('active'), scopeDigest, controlDigest: digest, membershipEpoch: z.int().nonnegative(),
    membershipUntil: time, admissionDigest: digest, acceptanceDigest: digest, admittedAt: z.iso.datetime(),
    credentialValidFrom: time, credentialValidUntil: time,
  }) }),
});

export const membershipParticipant = z.strictObject({
  chainId, org: address, member: address, signer: address, purpose: z.enum(['consent', 'approval']),
});
export type MembershipParticipant = z.infer<typeof membershipParticipant>;
export type MembershipReview = z.infer<typeof consent> | z.infer<typeof approval>;

/** Recompute every identifier from the chosen accounts. Strict shapes also prevent opaque extra claims. */
export function reviewMembership(raw: unknown, person: MembershipParticipant, now: number): MembershipReview | null {
  const parsed = z.union([consent, approval]).safeParse(raw);
  if (!parsed.success || !membershipParticipant.safeParse(person).success || !Number.isSafeInteger(now)) return null;
  const review = parsed.data;
  const { org, member, signer, chainId, purpose } = person;
  const { scope, envelope: e } = review;
  const prefix = 'eip155:' + chainId + ':';
  if (org === member || org === signer || e.signer !== signer || e.chainId !== chainId || e.purpose !== purpose ||
      scope.organization !== prefix + org || scope.issuer !== 'did:pkh:' + prefix + org ||
      scope.subject !== 'did:pkh:' + prefix + member || e.scopeDigest !== accountDigest(scope) ||
      e.decision.scopeDigest !== e.scopeDigest) return null;
  if ('challenge' in review) {
    const { challenge: q, envelope: { decision: d } } = review;
    const c = d.consent;
    if (signer !== member || d.owner !== member || c.member !== member || c.org !== org ||
        c.chainId !== chainId || c.validFrom > now || c.validUntil <= now || c.agreementDigest !== e.agreementDigest ||
        q.issuer !== scope.issuer || q.subject !== scope.subject || q.agreementDigest !== e.agreementDigest ||
        q.definitionDigest !== c.definitionDigest || q.created > now || now >= q.expires || q.expires - q.created > 60) return null;
  } else {
    const { scope: s, envelope: { decision: d } } = review;
    if (signer === member || s.steward !== signer || d.agreementDigest !== e.agreementDigest || s.admittedAt !== d.admittedAt ||
        d.validFrom > now || d.validUntil <= now || d.credentialValidFrom < d.validFrom || d.credentialValidFrom > now ||
        d.credentialValidUntil <= now || d.credentialValidUntil > d.membershipUntil ||
        Date.parse(d.admittedAt) > d.credentialValidFrom * 1000) return null;
  }
  return review;
}
