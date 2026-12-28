// Spec 470 §4.3. An enrolled custodian may drive this client before account
// deployment. The private ports authenticate the session and pin the account.
// Never install the ordinary Home bearer session as a predeployment shortcut.
import {
  accountProofDigest, encodeAccountObject, parseDidPkhEip155, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { membershipDecisionDigest, reviewMembership } from '@ap-home/shared/membership-decision';
import {
  BOUND_MEMBERSHIP_PROFILE, boundAcceptanceRelease, prepareBoundMembershipIntroduction, boundIssuerRelease,
  boundMembershipDisclosure, boundMembershipPlan, boundMembershipWrapper, createBoundMembershipIntroduction,
  membershipAcceptanceDraft, signBoundMembershipPresentation, type BoundMembershipEnrollment,
} from '@ap-home/shared/membership-exchange';
import type { Hex } from 'viem';

export type MembershipReleaseReview = Readonly<{
  purpose: 'acceptance' | 'consent' | 'introduction' | 'presentation';
  holder: string; issuer: string; recipient: string; factory: Hex;
  initializationDigest: Hex; agreementDigest: Hex; releaseDigest: Hex;
  expires: number; disclosure: string;
  admittedAt?: string; membershipUntil?: number; consentUntil?: number; termsContext?: string;
  pairingDigest?: Hex; credentialDigest?: Hex; requestDigest?: Hex; validFrom?: string; validUntil?: string;
  retentionSeconds?: number; onwardSharing?: boolean;
}>;

export type PrivateMembershipPorts = {
  plan: BoundMembershipEnrollment; holder: string; issuer: string; workshopDid: string; agreementDigest: Hex;
  now(): number;
  sign(digest: Hex): Promise<Hex>;
  send(command: object): Promise<Record<string, unknown> | null>;
  /** Return exactly the digest the custodian just approved, or null to decline. */
  approve(shown: MembershipReleaseReview): Promise<Hex | null>;
};
const fail = (): never => { throw Error('private_membership_unavailable'); };
const keyPrefix = 'credential.received:organization:ap-account-v1:';
const receipt = (key: string) => key.startsWith(keyPrefix) && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(key.slice(keyPrefix.length));

export function createPrivateMembershipClient(options: PrivateMembershipPorts) {
  const { holder, issuer, agreementDigest, sign, send, approve, now } = options;
  const { workshopDid } = options;
  const plan = boundMembershipPlan(options.plan, holder, agreementDigest);
  const { chainId, factory, initializationDigest } = plan;
  const member = plan.address.toLowerCase(), org = parseDidPkhEip155(issuer)?.address;
  if (!org || new Set([holder, issuer, workshopDid]).size !== 3 ||
      [issuer, workshopDid].some(d => parseDidPkhEip155(d)?.chainId !== chainId)) return fail();
  const channel = { holder, 'verifier': workshopDid, agreementDigest, plan };
  const identity = { holder, issuer, factory, initializationDigest, agreementDigest };
  const used = new Set<Hex>(); // One custodian review per release. The agent also consumes each channel.
  const time = () => {
    const t = now();
    return Number.isSafeInteger(t) && t > 0 ? t : fail();
  };
  const ask = async (body: object) => await send({ ...body, profile: BOUND_MEMBERSHIP_PROFILE }) ?? fail();
  async function release(details: Omit<MembershipReleaseReview, keyof typeof identity>) {
    const { releaseDigest, expires } = details;
    if (time() >= expires || used.has(releaseDigest)) return fail();
    used.add(releaseDigest);
    if (await approve(Object.freeze({ ...identity, ...details })) !== releaseDigest || time() >= expires) return fail();
  }

  /** A protected church enrollment supplies the current, unsigned acceptance
   * draft and checks the admission independently on receipt. No public route. */
  async function signAcceptance(draft: unknown) {
    const envelope = membershipAcceptanceDraft.parse(draft);
    const { admittedAt, membershipUntil } = envelope.decision;
    if (envelope.agreementDigest !== agreementDigest || Date.parse(admittedAt) > time() * 1000) return fail();
    const releaseDigest = boundAcceptanceRelease({ envelope, issuer, plan });
    await release({ purpose: 'acceptance', recipient: issuer, releaseDigest, expires: membershipUntil,
      admittedAt, membershipUntil, disclosure: 'Accept church membership. Send the signed acceptance and account setup to the church.' });
    const signature = await sign(membershipDecisionDigest({ ...envelope, releaseDigest }));
    if (time() >= membershipUntil) return fail();
    return { ...envelope, releaseDigest, signature, wrapper: boundMembershipWrapper(plan, signature) };
  }

  async function consent() {
    const target = { org: org!, member, purpose: 'consent' as const };
    const who = { ...target, signer: member, chainId };
    const draft = await ask({ ...target, action: 'draft' });
    const review = reviewMembership(draft.review, who, time());
    if (!review || !('challenge' in review) || review.envelope.agreementDigest !== agreementDigest ||
        review.scope.issuer !== issuer) return fail();
    const { envelope, challenge } = review;
    const c = envelope.decision.consent;
    const releaseDigest = boundIssuerRelease({ plan, review });
    await release({ purpose: 'consent', recipient: issuer, releaseDigest, consentUntil: c.validUntil, termsContext: c.termsContext,
      expires: Math.min(c.validUntil, challenge.expires),
      disclosure: 'Request a private membership credential. Send consent, proof of account control and account setup to the church.' });
    const signature = await sign(membershipDecisionDigest({ ...envelope, releaseDigest }));
    if (!reviewMembership(review, who, time())) return fail();
    const statement = await secureAccountBody('ApSubjectControlV1', challenge, agreementDigest, {
      did: holder, custodyEpoch: 0, signTypedData: t => sign(accountProofDigest(t)),
    });
    if (!reviewMembership(review, who, time())) return fail();
    const decision = await ask({ ...target, action: 'decide', review, signature, statement: encodeAccountObject(statement),
      wrapper: boundMembershipWrapper(plan, signature), subjectWrapper: boundMembershipWrapper(plan, statement.proof.proofValue), releaseDigest });
    if (decision.accepted !== true) return fail();
    // The host must use the existing Ask and entitlement checks. Consent grants no execution rights.
    return { toolId: 'credential.request', args: { org: org!, credentialType: 'OrganizationMember' } } as const;
  }

  async function check(key: string) {
    if (!receipt(key)) return fail();
    const r = await ask({ action: 'check', key });
    if (r.result === 'revoked' || r.result === 'suspended') return { result: r.result };
    if (r.result !== 'valid' || r.issuer !== issuer || r.holder !== holder || r.chainId !== chainId ||
        r.agreementDigest !== agreementDigest || r.verifier !== workshopDid ||
        typeof r.checkedAt !== 'number' || !Number.isSafeInteger(r.checkedAt) || r.checkedAt > time() ||
        typeof r.validUntil !== 'string' || !(Date.parse(r.validUntil) > time() * 1000)) return { result: 'unverified' };
    return { result: 'valid', holder, issuer, checkedAt: r.checkedAt, validUntil: r.validUntil };
  }

  async function introduce(pairingDigest: Hex) {
    const input = { ...channel, pairingDigest };
    const created = time();
    const { body, releaseDigest, pairingCommitment } = prepareBoundMembershipIntroduction({ ...input, now: created });
    if (used.has(pairingCommitment)) return fail();
    used.add(pairingCommitment);
    await release({ purpose: 'introduction', recipient: workshopDid, pairingDigest, releaseDigest, expires: created + 300,
      disclosure: 'Introduce your agent to the workshop. Send your account identifier, pairing proof and account setup. Membership stays private.' });
    const signed = await createBoundMembershipIntroduction({ ...input, chainId, body, custodyEpoch: 0, releaseDigest, sign, now: time() });
    if (time() >= created + 300) return fail();
    const r = await ask({ action: 'introduce', introduction: signed.introduction, wrapper: signed.wrapper, releaseDigest });
    if (r.channelBinding !== signed.channelBinding || time() >= created + 300) return fail();
    return signed;
  }

  async function decline(channelBinding: Hex) {
    if ((await ask({ action: 'decline', channelBinding })).declined !== true) return fail();
  }

  async function present({ key, request, channelBinding }: { key: string; request: string; channelBinding: Hex }) {
    if (!receipt(key) || !request || request.length > 16384) return fail();
    const exchange = { key, request, channelBinding };
    const review = await ask({ ...exchange, action: 'review' });
    if (typeof review.credential !== 'string') return fail();
    const input = { ...channel, issuer, request, channelBinding, credential: review.credential };
    const { releaseDigest, release: r, credential } = boundMembershipDisclosure({ ...input, now: time() });
    if (review.releaseDigest !== releaseDigest || key !== keyPrefix + r.credentialDigests[0]) return fail();
    try {
      await release({ purpose: 'presentation', recipient: workshopDid, releaseDigest, expires: r.expires,
        retentionSeconds: r.retentionSeconds, onwardSharing: r.onwardSharing,
        validFrom: credential.validFrom, validUntil: credential.validUntil,
        requestDigest: r.requestDigest, credentialDigest: r.credentialDigests[0],
        disclosure: 'Send the full church membership credential, your identifier, status evidence and account setup for workshop admission. The workshop agrees to no retention or onward sharing.' });
    } catch {
      await decline(channelBinding);
      return fail();
    }
    if ((await ask({ ...exchange, action: 'approve', releaseDigest })).approved !== true) return fail();
    const signed = await signBoundMembershipPresentation({ ...input, sign, releaseDigest, custodyEpoch: 0, now: time() });
    if (time() >= r.expires) return fail();
    const result = await ask({ ...exchange, ...signed, action: 'present' });
    if (result.request !== request || result.channelBinding !== channelBinding || result.presentation !== signed.presentation ||
        result.wrapper !== signed.wrapper || typeof result.opening !== 'string' || !result.opening ||
        result.opening.length > 131072 || time() >= r.expires) return fail();
    return { request, channelBinding, ...signed, opening: result.opening };
  }

  return Object.freeze({ signAcceptance, consent, check, introduce, decline, present });
}
