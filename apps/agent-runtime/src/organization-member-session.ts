// Spec 470. The person's private credential ceremonies. Issuance and the membership
// request still go through the ordinary harness, including every mandate check.
import {
  accountDigest, accountObjectFault, accountSignatureKind, decodeAccountObject, parseDidPkhEip155,
  accountProofTypedData, accountProofDigest, attachAccountProof, encodeAccountObject,
  verifyAccountCredential, verifyAccountProof, verifyAccountRequest,
} from '@agenticprimitives/verifiable-credentials/account';
import { reviewMembership } from '@ap-home/shared/membership-decision';
import { membershipWrapper as wrapper, readBoundMembershipSignature } from './organization-member-bound.js';
import {
  BOUND_MEMBERSHIP_PROFILE, boundMembershipPlan, boundIntroductionRelease, boundIssuerRelease,
  boundMembershipDisclosure, boundMembershipWrapper, type BoundMembershipEnrollment,
  membershipDisclosure, membershipIntroduction, membershipPresentationBody,
} from '@ap-home/shared/membership-exchange';
import { z } from 'zod';
import type { MembershipDecisionService } from './organization-member-decisions.js';
import { inspectMembershipCredential } from './organization-member-holder.js';
import { membershipAddress, membershipDigest, membershipScope } from './organization-member-profile.js';
import { agreement, pilot, type OrganizationMemberEnv } from './organization-member-providers.js';
import { MEMBER_VAULT_OP, organizationMemberVault } from './organization-member-vault.js';

export interface MembershipSessionEnv extends OrganizationMemberEnv {
  CHAIN_ID: string;
  ORGANIZATION_MEMBER_DECISIONS?: MembershipDecisionService;
  /** Explicitly approved verifier. No callback, directory or untrusted URL from the request. */
  ORGANIZATION_MEMBER_WORKSHOP?: string;
}

const target = { purpose: z.enum(['consent', 'approval']), member: membershipAddress, org: membershipAddress, wire: z.unknown().optional() };
const key = z.string().regex(/^credential\.received:organization:ap-account-v1:0x(?!0{64}$)[0-9a-f]{64}$/);
const exchange = { key, request: z.string().min(1).max(16384),
  channelBinding: membershipDigest.transform(x => x as `0x${string}`) };
const digest = membershipDigest.transform(x => x as `0x${string}`);
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('draft'), ...target }),
  z.strictObject({ action: z.literal('decide'), ...target, review: z.unknown(),
    signature: z.string().max(4098).refine(s => !!accountSignatureKind(s)).transform(x => x as `0x${string}`),
    statement: z.string().max(16384).optional(), wrapper: wrapper.optional(),
    subjectWrapper: wrapper.optional(), releaseDigest: digest.optional() }),
  z.strictObject({ action: z.literal('check'), key }),
  z.strictObject({ action: z.literal('introduce'), introduction: z.string().min(1).max(16384),
    wrapper: wrapper.optional(), releaseDigest: digest.optional() }),
  z.strictObject({ action: z.literal('decline'), channelBinding: membershipDigest }),
  z.strictObject({ action: z.literal('review'), ...exchange }),
  z.strictObject({ action: z.literal('approve'), ...exchange, releaseDigest: membershipDigest }),
  z.strictObject({ action: z.literal('present'), ...exchange, presentation: z.string().min(1).max(147456), wrapper: wrapper.optional() }),
]);
type Call = (owner: string, operation: string, body: unknown) => Promise<Record<string, unknown>>;

function inner(wire: string) {
  const proof = decodeAccountObject(wire)?.proof as { custodyEpoch?: unknown; proofValue?: unknown } | undefined;
  if (proof?.custodyEpoch !== 0 || typeof proof.proofValue !== 'string' || !accountSignatureKind(proof.proofValue))
    throw Error('membership_proof_mismatch');
  return proof.proofValue as `0x${string}`;
}

/** The caller established live custody through a deployed Home session or separately
 * authenticated private predeployment enrollment. Never accept a subject from a wire. Return only
 * the authenticated decision, a checked summary or one approved disclosure. */
export async function organizationMemberAction(env: MembershipSessionEnv, person: string, input: unknown, call: Call,
  now = () => Math.floor(Date.now() / 1000)): Promise<Record<string, unknown> | null> {
  try {
    const { profile: selected, ...raw } = z.record(z.string(), z.unknown()).parse(input);
    const data = command.parse(raw);
    const s = pilot.parse(JSON.parse(env.ORGANIZATION_MEMBER_PILOT ?? ''));
    const { chainId, org, profile, agreementDigest } = s;
    const valid = () => {
      const at = now();
      return Number.isSafeInteger(at) && s.validFrom <= at && at < s.validUntil;
    };
    if (env.CHAIN_ID !== String(chainId) || membershipAddress.parse(person) !== person || person === org || !valid()) return null;
    if ('purpose' in data && (data.org !== org || (data.purpose === 'consent') !== (data.member === person) ||
        (data.purpose === 'approval') !== Object.hasOwn(data, 'wire'))) return null;
    const member = 'member' in data ? data.member : person;
    const scope = membershipScope(chainId, org, member, profile);
    if (org === member || !s.participants.includes(accountDigest(scope))) return null;

    // The public session's custody gate is unchanged. The optional holder mode
    // is selected independently by the trusted pilot and by this exact action.
    const boundMode = !!s.boundHolder && !('purpose' in data && data.purpose === 'approval');
    if (selected !== (boundMode ? BOUND_MEMBERSHIP_PROFILE : undefined)) return null;
    const reader = env.ORGANIZATION_MEMBER_BOUND_HOLDER;
    let plan: BoundMembershipEnrollment | undefined;
    if (boundMode) {
      const policyDigest = await reader?.policyDigest;
      if (!reader?.enrollment || policyDigest !== s.boundHolder?.policyDigest) return null;
      plan = boundMembershipPlan(await reader.enrollment({ member, chainId, agreementDigest }), scope.subject, agreementDigest);
      if (!valid() || plan.policyDigest !== policyDigest || plan.baseAgreementDigest !== s.boundHolder?.baseAgreementDigest) return null;
    } else if (Object.hasOwn(raw, 'wrapper') || Object.hasOwn(raw, 'subjectWrapper') ||
        (data.action !== 'approve' && Object.hasOwn(raw, 'releaseDigest'))) return null;

    if (data.action === 'draft' || data.action === 'decide') {
      const service = env.ORGANIZATION_MEMBER_DECISIONS;
      if (!service) return null;
      // Only a live independently verified wire may identify the approval for this Ask turn.
      const bound = data.purpose === 'approval'
        ? await service.bindMandate?.({ org, member, steward: person, wire: data.wire }) : null;
      if (data.purpose === 'approval' && (!bound || !membershipDigest.safeParse(bound.mandateDigest).success)) return null;
      const who = { purpose: data.purpose, member, org, signer: person, chainId };
      const review = reviewMembership(data.action === 'draft' ? await service.draft(who) : data.review, who, now());
      if (!review || !valid() || review.envelope.agreementDigest !== agreementDigest ||
          ('steward' in review.scope && review.scope.mandateDigest !== bound?.mandateDigest)) return null;
      const pins = 'challenge' in review ? review.envelope.decision.consent : review.envelope.decision;
      if (pins.definitionDigest !== s.definitionDigest || pins.policyDigest !== s.policyDigest ||
          ('termsContext' in pins && (pins.termsContext !== s.termsContext || pins.maxHeadAgeSeconds !== s.maxHeadAgeSeconds ||
            pins.maxAnchorDelaySeconds !== s.maxAnchorDelaySeconds))) return null;
      if (plan && review.envelope.custodyEpoch !== 0) return null;
      if (data.action === 'draft') return { review };
      if (('challenge' in review) !== !!data.statement) return null;
      if (plan && (data.releaseDigest !== boundIssuerRelease({ review, plan }) ||
          data.wrapper !== boundMembershipWrapper(plan, data.signature) ||
          data.subjectWrapper !== boundMembershipWrapper(plan, inner(data.statement!)))) return null;
      const outcome = await service.submit({
        scope: review.scope, envelope: { ...review.envelope, signature: data.signature,
          ...(plan && { wrapper: data.wrapper! }) },
        ...(plan && { releaseDigest: data.releaseDigest! }),
        ...('challenge' in review ? { control: { challenge: review.challenge, statement: data.statement!,
          ...(plan && { wrapper: data.subjectWrapper! }) } } : {}),
      });
      return outcome?.accepted === true && valid() ? { accepted: true } : null;
    }

    const holder = env.ORGANIZATION_MEMBER_HOLDER;
    if (!holder) return null;
    const workshopDid = env.ORGANIZATION_MEMBER_WORKSHOP;
    const available = workshopDid && parseDidPkhEip155(workshopDid)?.chainId === chainId &&
      workshopDid !== scope.subject && workshopDid !== scope.issuer ? workshopDid : undefined;
    const ports = { now, accounts: { readAccountSignature: (q: Parameters<typeof holder.readAccountSignature>[0]) => holder.readAccountSignature(q) } };
    const share = async (command: object) => {
      const bound = plan ? { ...command, enrollmentDigest: accountDigest(plan) } : command;
      const out = await call(person, MEMBER_VAULT_OP, { action: 'share', command: bound });
      return out.ok === true && !out.auditUnrecorded && valid();
    };
    const channel = { chainId, holder: scope.subject, issuer: scope.issuer, 'verifier': available ?? '', agreementDigest };
    if (data.action === 'decline') return await share(data) ? { declined: true } : null;
    if (data.action === 'introduce') {
      if (!available) return null;
      const intro = membershipIntroduction({ ...channel, now: now(), introduction: data.introduction });
      if (plan) {
        const { releaseDigest, pairingCommitment } = boundIntroductionRelease({
          ...channel, plan, pairingDigest: intro.pairingDigest, body: intro.body,
        });
        if (intro.custodyEpoch !== 0 || data.releaseDigest !== releaseDigest ||
            data.wrapper !== boundMembershipWrapper(plan, intro.signature) ||
            !await readBoundMembershipSignature(s, reader, {
              purpose: 'agent-introduction', chainId, address: person as `0x${string}`, agreementDigest,
              digest: intro.digest, innerSignature: intro.signature, wrapper: data.wrapper,
            }, now) || !valid() || now() >= intro.expires) return null;
        return await share({ action: 'introduce', channelBinding: intro.channelBinding, expires: intro.expires,
          pairingCommitment }) ? { channelBinding: intro.channelBinding } : null;
      }
      const r = await holder.readAccountSignature({ chainId, address: person as `0x${string}`,
        at: 'head', digest: intro.digest, signature: intro.signature });
      const at = now();
      if (r.kind !== 'smart-agent' || r.signatureValid !== true || r.custodyEpoch !== intro.custodyEpoch ||
          !membershipDigest.safeParse(r.block.hash).success || typeof r.block.number !== 'bigint' || r.block.number < 0n ||
          !Number.isSafeInteger(r.block.timestamp) || r.block.timestamp > at || at - r.block.timestamp > s.maxHeadAgeSeconds ||
          intro.expires <= at || !valid()) return null;
      return await share({ action: 'introduce', channelBinding: intro.channelBinding, expires: intro.expires })
        ? { channelBinding: intro.channelBinding } : null;
    }

    // Never open a record on behalf of an unauthenticated question. Refuse a
    // verifier, purpose or retention mismatch before even asking its account.
    if (data.action !== 'check') {
      const q = decodeAccountObject(data.request);
      if (!available || q?.verifier !== available || q.issuer !== scope.issuer || q.purpose !== 'workshop-admission' ||
          q.retentionSeconds !== 0 || q.onwardSharing !== false || q.definitionDigest !== s.definitionDigest ||
          accountDigest({ queries: q.queries }) !== accountDigest({ queries: [{ id: 'q1',
            fields: ['/credentialSubject/member', '/credentialSubject/organization'] }] })) return null;
      const question = await verifyAccountRequest({ request: data.request, holder: scope.subject,
        channelBinding: data.channelBinding, agreement: agreement(s, scope.organization), ports });
      if (question.result !== 'valid' || !question.request || question.request.expires <= now() || !valid()) return null;
      if (data.action !== 'present' && !await share({ action: 'pending', channelBinding: data.channelBinding })) return null;
    }

    const stored = await organizationMemberVault(call).read(person, data.key);
    const record = stored?.record;
    if (!record || record.profile !== profile || !valid()) return null;
    const vc = decodeAccountObject(record.credential);
    if (!vc || data.key !== 'credential.received:organization:' + profile + ':' + accountDigest(vc)) return null;
    const checked = await inspectMembershipCredential({
      now, readAccountSignature: ports.accounts.readAccountSignature,
      standing: o => holder.standing(o), issuanceAnchor: (o, q) => holder.issuanceAnchor(o, q),
      status: (o, q) => holder.status(o, q), issuerTrust: q => holder.issuerTrust(q),
    }, { ...s, member }, record, verifyAccountCredential);
    if (!('decision' in checked)) {
      if (data.action !== 'check') return null;
      return { result: checked.reason === 'credential_revoked' ? 'revoked' :
        checked.reason === 'credential_suspended' ? 'suspended' : 'unverified' };
    }
    if (!valid() || checked.deadline <= now()) return null;
    if (data.action === 'check') return { result: 'valid', ...channel, checkedAt: now(), validUntil: vc.validUntil };

    const answer = { ...channel, request: data.request, channelBinding: data.channelBinding, credential: record.credential, now: now() };
    const { releaseDigest, release } = plan
      ? boundMembershipDisclosure({ ...answer, plan }) : membershipDisclosure(answer);
    if (data.action === 'review') return { credential: record.credential, releaseDigest };
    if (data.action === 'approve') {
      if (data.releaseDigest !== releaseDigest) return null;
      return await share({ action: 'approve', channelBinding: data.channelBinding, releaseDigest, expires: release.expires })
        ? { approved: true } : null;
    }
    const vp = decodeAccountObject(data.presentation);
    if (!vp || accountObjectFault('ApPresentationV1', vp) || typeof vp.created !== 'number' ||
        typeof vp.expires !== 'number' || vp.created > now() || vp.expires <= now()) return null;
    const { proof: _proof, ...body } = vp;
    const expectedBody = membershipPresentationBody({ ...answer, now: vp.created });
    if (accountDigest(body) !== accountDigest(expectedBody)) return null;
    const expected = { signer: scope.subject, agreementDigest };
    if (plan) {
      const signature = inner(data.presentation);
      if (data.wrapper !== boundMembershipWrapper(plan, signature) ||
          data.presentation !== encodeAccountObject(attachAccountProof('ApPresentationV1', expectedBody, expected, 0, signature))) return null;
      const digest = accountProofDigest(accountProofTypedData('ApPresentationV1', expectedBody, expected, 0));
      if (!await readBoundMembershipSignature(s, reader, {
        purpose: 'credential-presentation', chainId, address: person as `0x${string}`, agreementDigest,
        digest, innerSignature: signature, wrapper: data.wrapper,
      }, now)) return null;
    } else {
      const proof = await verifyAccountProof({ primaryType: 'ApPresentationV1', secured: vp, expected,
        at: { head: { now: now(), maxAgeSeconds: s.maxHeadAgeSeconds } }, accounts: ports.accounts });
      if (proof.result !== 'valid') return null;
    }
    const deadline = Math.min(checked.deadline, vp.expires, release.expires);
    if (deadline <= now() || !valid() ||
        !await share({ action: 'take', channelBinding: data.channelBinding, releaseDigest }) || deadline <= now()) return null;
    return { request: data.request, channelBinding: data.channelBinding, presentation: data.presentation, opening: record.opening,
      ...(plan && { wrapper: data.wrapper }) };
  } catch {
    // No credential, protected decision, private identifier or upstream exception in telemetry.
    return null;
  }
}
