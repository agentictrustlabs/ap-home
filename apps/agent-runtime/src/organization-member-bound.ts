// Spec 470 §4.3. PKH with a separately negotiated holder policy. The installed
// account suite predates the detached evidence option. Reuse its closed proof
// codec and signed digest. Never present a simulated result as a deployed read.
import { z } from 'zod';
import { parseErc6492Signature, serializeErc6492Signature, type Hex } from 'viem';
import {
  accountDigest, accountObjectFault, accountProofDigest, accountProofTypedData, accountSignatureKind,
  attachAccountProof, decodeAccountObject, encodeAccountObject, parseDidPkhEip155, verifyAccountSubjectControl,
  type AccountBlock, type AccountSubjectControlBody,
} from '@agenticprimitives/verifiable-credentials/account';
import {
  BOUND_MEMBERSHIP_PROFILE, boundMembershipAgreement, type BoundMembershipEnrollment,
} from '@ap-home/shared/membership-exchange';
import { membershipDigest, membershipScope } from './organization-member-profile.js';
import type { pilot } from './organization-member-providers.js';

type Pilot = z.infer<typeof pilot>;
const digest = membershipDigest.transform(x => x as Hex);
export const boundMembershipPins = z.strictObject({
  profile: z.literal(BOUND_MEMBERSHIP_PROFILE), baseAgreementDigest: digest, policyDigest: digest,
});
export const membershipWrapper = z.string().max(16386).regex(/^0x(?:[0-9a-f]{2})+$/)
  .endsWith('6492'.repeat(16)).transform(x => x as Hex);
export type MembershipBoundQuery = {
  purpose: 'credential-subject' | 'credential-presentation' | 'agent-introduction' |
    'relationship-acceptance' | 'credential-consent';
  chainId: number; address: Hex; agreementDigest: Hex; digest: Hex; innerSignature: Hex; wrapper: Hex;
};
type Path = { deployed: false; path: 'simulated-6492' } | { deployed: true; path: 'unwrapped-1271' };
const observedBlock = z.strictObject({
  number: z.bigint().nonnegative(), hash: digest, timestamp: z.int().nonnegative(),
});
const validObservation = z.discriminatedUnion('deployed', [
  z.strictObject({ kind: z.literal('verified'), custodyEpoch: z.literal(0), block: observedBlock,
    deployed: z.literal(false), path: z.literal('simulated-6492') }),
  z.strictObject({ kind: z.literal('verified'), custodyEpoch: z.literal(0), block: observedBlock,
    deployed: z.literal(true), path: z.literal('unwrapped-1271') }),
]);
type Observation = { kind: 'unread' | 'refused' } |
  ({ kind: 'verified'; custodyEpoch: 0; block: AccountBlock } & Path);

/** The independent service implements the core BoundHolderReader. Each approved
 * address has its own private initialization pin. No generic RPC or factory call.
 * Only the trusted holder and decision service can open an enrollment. */
export interface MembershipBoundHolderReader {
  readonly policyDigest: Hex | Promise<Hex>;
  readBoundHolderSignature(query: MembershipBoundQuery): Promise<Observation>;
  enrollment?(q: { chainId: number; member: string; agreementDigest: Hex }): Promise<BoundMembershipEnrollment | null>;
}

export async function readBoundMembershipSignature(s: Pilot, reader: MembershipBoundHolderReader | undefined,
  query: MembershipBoundQuery, now: () => number): Promise<({ block: AccountBlock } & Path) | null> {
  try {
    const { address, chainId, agreementDigest, innerSignature, wrapper, purpose } = query;
    const t = now();
    if (!s.boundHolder || !reader || !Number.isSafeInteger(t) || t < s.validFrom || t >= s.validUntil ||
        !['relationship-acceptance', 'credential-consent', 'credential-subject', 'credential-presentation',
          'agent-introduction'].includes(purpose) ||
        chainId !== s.chainId || agreementDigest !== s.agreementDigest ||
        boundMembershipAgreement(s.boundHolder) !== s.agreementDigest || !digest.safeParse(query.digest).success ||
        !/^0x(?!0{40}$)[0-9a-f]{40}$/.test(address) || address === s.org ||
        !s.participants.includes(accountDigest(membershipScope(chainId, s.org, address, s.profile))) ||
        !accountSignatureKind(innerSignature) || !membershipWrapper.safeParse(wrapper).success) return null;
    const plan = parseErc6492Signature(wrapper);
    if (!plan.address || !plan.data || plan.data === '0x' || plan.signature !== innerSignature ||
        serializeErc6492Signature({ address: plan.address, data: plan.data, signature: innerSignature }) !== wrapper ||
        await reader.policyDigest !== s.boundHolder.policyDigest) return null;
    const result = validObservation.safeParse(await reader.readBoundHolderSignature({ purpose, address, chainId,
      agreementDigest, digest: query.digest, innerSignature, wrapper }));
    const end = now();
    if (!result.success || !Number.isSafeInteger(end) || end < t || end >= s.validUntil) return null;
    const answer = result.data, { block } = answer;
    if (block.timestamp > end || end - block.timestamp > s.maxHeadAgeSeconds) return null;
    return answer.deployed ? { block, deployed: true, path: answer.path } : { block, deployed: false, path: answer.path };
  } catch { return null; }
}

export type MembershipControl = { challenge: AccountSubjectControlBody; statement: string; wrapper?: Hex };

/** Signed bytes and purpose are the original account profile. A detached wrapper
 * travels only on the explicitly bound path. Consume only the issuer's nonce. */
export async function verifyMembershipControl(s: Pilot, reader: MembershipBoundHolderReader | undefined,
  i: Parameters<typeof verifyAccountSubjectControl>[0] & { wrapper?: Hex }, observed?: (block: AccountBlock) => void) {
  const refused = { result: 'invalid' } as const;
  if (!s.boundHolder) return i.wrapper === undefined ? verifyAccountSubjectControl(i) : refused;
  try {
    const { challenge, statement, wrapper, ports } = i;
    const who = parseDidPkhEip155(challenge.subject)?.address;
    if (!who || !ports.now || !ports.consumeChallenge || !wrapper || typeof statement !== 'string') return refused;
    const scope = membershipScope(s.chainId, s.org, who, s.profile);
    const current = () => {
      const t = ports.now!();
      return Number.isSafeInteger(t) && t >= s.validFrom && t < s.validUntil && t >= challenge.created && t < challenge.expires;
    };
    if (challenge.issuer !== scope.issuer || challenge.subject !== scope.subject || !current() ||
        challenge.agreementDigest !== s.agreementDigest || challenge.definitionDigest !== s.definitionDigest ||
        challenge.expires - challenge.created > Math.min(60, i.agreement.maxSubjectControlSeconds) ||
        i.agreement.digest !== s.agreementDigest || i.agreement.chainId !== s.chainId ||
        i.agreement.maxHeadAgeSeconds !== s.maxHeadAgeSeconds ||
        !i.agreement.definitions.some(d => d.credentialType === scope.credentialType &&
          d.definitionDigest === s.definitionDigest && d.policyDigest === s.policyDigest)) return refused;
    const secured = decodeAccountObject(statement);
    if (!secured || accountObjectFault('ApSubjectControlV1', secured)) return refused;
    const innerSignature = (secured.proof as { proofValue: Hex }).proofValue;
    const expected = { signer: scope.subject, agreementDigest: s.agreementDigest };
    const exact = attachAccountProof('ApSubjectControlV1', challenge, expected, 0, innerSignature);
    if (statement !== encodeAccountObject(exact)) return refused;
    const digest = accountProofDigest(accountProofTypedData('ApSubjectControlV1', challenge, expected, 0));
    const proof = await readBoundMembershipSignature(s, reader, {
      purpose: 'credential-subject', chainId: s.chainId, address: who, agreementDigest: s.agreementDigest,
      digest, innerSignature, wrapper,
    }, ports.now);
    if (!proof || !current()) return refused;
    observed?.(proof.block);
    const taken = await ports.consumeChallenge({
      kind: 'subject-control', issuer: scope.issuer, subject: scope.subject, nonce: challenge.nonce,
    });
    return taken.kind === 'consumed' ? { result: 'valid' } as const : refused;
  } catch { return refused; }
}
