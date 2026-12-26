// THE PERSON'S APPROVAL OF ONE CREDENTIAL REQUEST (Ring 0 spec 467 §4). One builder, so what her Home asks her to sign and
// what the presenter Worker judges are the same document.
//
// It is a `credential.present` mandate she grants to her estate's own agent: this verifier, this exact request, these exact
// credentials, for five minutes. It moves nothing, spends nothing, and no contract accepts it for an act.
import { PRESENTATION_RAR_TYPE, ROOT_AUTHORITY, buildDigestBindingCaveat, intentDigest, presentationHandler, presentationIntent,
  type Delegation, type PresentationStepV1 } from '@agenticprimitives/delegation';
import type { Address, Hex } from 'viem';

/** Long enough to sign and send. The verifier's own request is usually older than this by then. */
export const PRESENTATION_APPROVAL_SECONDS = 300;
/** The key service's name for an estate's presentation key. A key with this role signs nothing but presentations. */
export const presentationKeyPurpose = (estate: string) => `presentation-key:${estate}-home-1`;

export interface PresentationApprovalTerms {
  /** The verifier, exactly as it proved itself: the audience of every presentation. */
  audience: string;
  requestDigest: Hex;
  /** `credentialSetOf` the documents that will be shown. */
  credentialSet: string;
  /** How many: one presentation is signed for each. */
  count: number;
}
export interface ApprovalEnforcers { digestBinding: Address; allowedMethods: Address; allowedTargets: Address; timestamp: Address; value: Address }

/** The mandate layer has one name per link for "which credential": here, the whole set the person was shown. */
export const presentationStep = (t: PresentationApprovalTerms): PresentationStepV1 =>
  ({ audience: t.audience, predicateDigest: t.requestDigest.toLowerCase() as Hex, issuerKeyId: t.credentialSet });

export function presentationApproval(i: { holder: Address; actor: Address; terms: PresentationApprovalTerms; enforcers: ApprovalEnforcers; salt: bigint; now: number }): Omit<Delegation, 'signature'> {
  const step = presentationStep(i.terms), intent = intentDigest(presentationIntent(step));
  return {
    delegator: i.holder, delegate: i.actor, authority: ROOT_AUTHORITY, salt: i.salt,
    caveats: [
      ...presentationHandler.toCaveats({
        type: PRESENTATION_RAR_TYPE, actions: ['present'], intentDigest: intent, validAfter: i.now - 30, validUntil: i.now + PRESENTATION_APPROVAL_SECONDS,
        limits: { audiences: step.audience, predicateDigests: step.predicateDigest, issuerKeyIds: step.issuerKeyId, maxPresentations: i.terms.count },
      } as never, i.enforcers as never),
      buildDigestBindingCaveat(i.enforcers.digestBinding, 'intent', intent),
    ],
  };
}
