/**
 * THE GATE SCRIPTS' ROOT-MANDATE CAVEATS — one builder, the Home's own.
 *
 * A mandate for a step nobody counts on chain must bind the PLAN the run checked, not only the sentence: spec 448 rule 4
 * (audit H-4) refuses an intent-only mandate `plan-unbound`. The Home mints with `mandateCaveats`
 * (`apps/home/src/home/mandate-caveats.ts`: handler bounds, then one digest binding per digest the requirement names —
 * intent, projection, offer, plan). Scripts used to hand-roll `[...handler.toCaveats(req), buildDigestBindingCaveat(…,
 * 'intent', …)]` (48 copies), which is exactly the intent-only shape. They call this instead; no digest code lives here.
 *
 * `gateMandateCaveats` also refuses (as the Home does, `assertPlanBound`) a requirement that names no plan digest: a gate
 * must not sign an authority for "this sentence, any plan". The named intent-only twin is `intentOnlyCaveatsForTwin`,
 * used ONLY by a script that is proving the refusal.
 */
import { buildDigestBindingCaveat, capabilityHandler, paymentHandler, type Caveat, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import type { Address, Hex } from '@agenticprimitives/types';
import { assertPlanBound, mandateCaveats } from '../../apps/home/src/home/mandate-caveats.ts';

export function gateMandateCaveats(requirement: MandateRequirementV1, enforcers: Record<string, unknown>): Caveat[] {
  assertPlanBound(requirement, String(enforcers.digestBinding));
  return mandateCaveats(requirement, enforcers as Record<string, Address>);
}

/** The retired shape (handler bounds + an intent binding only) — for a twin that proves `plan-unbound`; never a default. */
export function intentOnlyCaveatsForTwin(requirement: MandateRequirementV1, enforcers: Record<string, unknown>): Caveat[] {
  const handler = requirement.type === 'urn:ap:rar:treasury.payment.execute' ? paymentHandler : capabilityHandler;
  return [...handler.toCaveats(requirement, enforcers as never), buildDigestBindingCaveat(enforcers.digestBinding as Address, 'intent', requirement.intentDigest as Hex, requirement.maxRedemptions)];
}
