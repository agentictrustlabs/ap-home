// Spec 470. The person's private credential ceremonies. Issuance and the membership
// request still go through the ordinary harness, including every mandate check.
import {
  accountDigest, accountObjectFault, accountSignatureKind, decodeAccountObject, parseDidPkhEip155,
  verifyAccountCredential, verifyAccountProof, verifyAccountRequest,
} from '@agenticprimitives/verifiable-credentials/account';
import { reviewMembership } from '@ap-home/shared/membership-decision';
import { membershipDisclosure, membershipIntroduction, membershipPresentationBody } from '@ap-home/shared/membership-exchange';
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
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('draft'), ...target }),
  z.strictObject({ action: z.literal('decide'), ...target, review: z.unknown(),
    signature: z.string().max(4098).refine(s => !!accountSignatureKind(s)), statement: z.string().max(16384).optional() }),
  z.strictObject({ action: z.literal('check'), key }),
  z.strictObject({ action: z.literal('introduce'), introduction: z.string().min(1).max(16384) }),
  z.strictObject({ action: z.literal('decline'), channelBinding: membershipDigest }),
  z.strictObject({ action: z.literal('review'), ...exchange }),
  z.strictObject({ action: z.literal('approve'), ...exchange, releaseDigest: membershipDigest }),
  z.strictObject({ action: z.literal('present'), ...exchange, presentation: z.string().min(1).max(147456) }),
]);
type Call = (owner: string, operation: string, body: unknown) => Promise<Record<string, unknown>>;

/** The caller established a live custody-grade session for person. Return only
 * the authenticated decision, a checked summary or one approved disclosure. */
export async function organizationMemberAction(env: MembershipSessionEnv, person: string, input: unknown, call: Call,
  now = () => Math.floor(Date.now() / 1000)): Promise<Record<string, unknown> | null> {
  try {
    const data = command.parse(input);
    const s = pilot.parse(JSON.parse(env.ORGANIZATION_MEMBER_PILOT ?? ''));
    const { chainId, org, profile, agreementDigest } = s;
    const valid = () => {
      const at = now();
      return Number.isSafeInteger(at) && s.validFrom <= at && at < s.validUntil;
    };
    if (env.CHAIN_ID !== String(chainId) || membershipAddress.parse(person) !== person || person === org || !valid()) return null;
    const member = 'member' in data ? data.member : person;
    const scope = membershipScope(chainId, org, member, profile);
    if (org === member || !s.participants.includes(accountDigest(scope))) return null;

    if (data.action === 'draft' || data.action === 'decide') {
      const service = env.ORGANIZATION_MEMBER_DECISIONS;
      if (!service || data.org !== org || (data.purpose === 'consent') !== (member === person) ||
          (data.purpose === 'approval') !== Object.hasOwn(data, 'wire')) return null;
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
      if (data.action === 'draft') return { review };
      if (('challenge' in review) !== !!data.statement) return null;
      const outcome = await service.submit({
        scope: review.scope, envelope: { ...review.envelope, signature: data.signature },
        ...('challenge' in review ? { control: { challenge: review.challenge, statement: data.statement! } } : {}),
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
      const out = await call(person, MEMBER_VAULT_OP, { action: 'share', command });
      return out.ok === true && !out.auditUnrecorded && valid();
    };
    const channel = { chainId, holder: scope.subject, issuer: scope.issuer, 'verifier': available ?? '', agreementDigest };
    if (data.action === 'decline') return await share(data) ? { declined: true } : null;
    if (data.action === 'introduce') {
      if (!available) return null;
      const intro = membershipIntroduction({ ...channel, now: now(), introduction: data.introduction });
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
    const { releaseDigest, release } = membershipDisclosure(answer);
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
    if (accountDigest(body) !== accountDigest(membershipPresentationBody({ ...answer, now: vp.created }))) return null;
    const proof = await verifyAccountProof({ primaryType: 'ApPresentationV1', secured: vp,
      expected: { signer: scope.subject, agreementDigest }, at: { head: { now: now(), maxAgeSeconds: s.maxHeadAgeSeconds } },
      accounts: ports.accounts });
    const deadline = Math.min(checked.deadline, vp.expires, release.expires);
    if (proof.result !== 'valid' || deadline <= now() || !valid() ||
        !await share({ action: 'take', channelBinding: data.channelBinding, releaseDigest }) || deadline <= now()) return null;
    return { request: data.request, channelBinding: data.channelBinding, presentation: data.presentation, opening: record.opening };
  } catch {
    // No credential, protected decision, private identifier or upstream exception in telemetry.
    return null;
  }
}
