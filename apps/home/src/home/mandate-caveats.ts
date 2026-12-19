// THE ROOT MANDATE'S CAVEATS — pure (delegation builders only), so the Home's ask path and the live-gate scripts mint
// from ONE builder. Moved out of `ask.ts` unchanged; `ask.ts` re-exports it.
import { buildDigestBindingCaveat, capabilityHandler, paymentHandler, type Caveat, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import type { Address, Hex } from '@agenticprimitives/types';

const PAYMENT_TYPE = 'urn:ap:rar:treasury.payment.execute';

/**
 * THE CAVEATS A ROOT MANDATE CARRIES — the handler's bounds, then one digest binding per digest the requirement names,
 * exactly as `deriveMandate` builds a child's: the intent, and the projection / offer / PLAN when the requirement
 * names them (spec 408 §2.3; spec 448 rule 4; audit 2026-12-02 H-4). The plan binding is what makes the mandate the
 * act: the run's checked plan — steps, tool ids and arguments as written — so another plan, a repeated step or a
 * second run of the same sentence is refused (`plan-mismatch`) rather than re-spending this signature.
 */
export function mandateCaveats(requirement: MandateRequirementV1, enforcers: Record<string, Address>): Caveat[] {
  const handler = requirement.type === PAYMENT_TYPE ? paymentHandler : capabilityHandler;
  const n = requirement.maxRedemptions;
  const bind = (kind: 'intent' | 'projection' | 'offer' | 'plan', d: Hex | undefined): Caveat[] => (d ? [buildDigestBindingCaveat(enforcers.digestBinding as Address, kind, d, n)] : []);
  return [
    ...handler.toCaveats(requirement, enforcers as never),
    ...bind('intent', requirement.intentDigest as Hex),
    ...bind('projection', requirement.projectionDigest as Hex | undefined),
    ...bind('offer', requirement.offerDigest as Hex | undefined),
    ...bind('plan', requirement.planDigest as Hex | undefined),
  ];
}

/** A ROOT MANDATE IS PLAN-BOUND OR IT IS NOT MINTED (spec 448 rule 4; audit 2026-12-02 H-4 review). Every requirement the
 *  runtime raises from a parked run names the checked plan's digest (`planDigest`); one that does not would sign an
 *  authority for "this sentence, any plan" — the intent-only binding rule 4 makes an explicit opt-out, never a default.
 *  So a requirement without it is refused here, before anything is built or signed. Also refused: a deployment with no
 *  `DigestBindingEnforcer`, which cannot bind a mandate to anything. */
/** Does this requirement name the checked plan's digest? (A request parked before the pin bump under the retired
 *  hand-off exception does not.) */
export function isPlanBound(requirement: Pick<MandateRequirementV1, 'planDigest'>): boolean {
  return typeof requirement.planDigest === 'string' && /^0x[0-9a-fA-F]{64}$/.test(requirement.planDigest);
}

export function assertPlanBound(requirement: MandateRequirementV1, digestBinding: string): void {
  if (typeof digestBinding !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(digestBinding) || /^0x0{40}$/.test(digestBinding)) {
    throw new Error('This deployment cannot grant a mandate: the enforcer that binds authority to one request is not deployed here.');
  }
  // No exception: a step the agent hands to a specialist is plan-bound too — the specialist presents the member form.
  if (isPlanBound(requirement)) return;
  throw new Error('the agent asked for a mandate not bound to a checked plan — nothing was signed');
}

