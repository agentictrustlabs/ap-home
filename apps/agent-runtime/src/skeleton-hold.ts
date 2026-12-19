// Offer a partial draft when required facts are missing.
import type { OutcomePlanV1 } from '@agenticprimitives/orchestration';

export type HoldMode = 'ask' | 'skeleton';
export const HOLD_MODES: readonly HoldMode[] = ['ask', 'skeleton'];

/** The mode this run holds under: a comparison's toggle first, else the deployment's `SKILL_HOLD_DEFAULT`, else `ask`.
 *  An unknown value is `ask` — a misspelt knob must never turn the skeleton on silently. */
export function holdModeOf(toggle: string | undefined, envDefault: string | undefined): HoldMode {
  const v = (toggle ?? envDefault ?? '').trim().toLowerCase();
  return v === 'skeleton' ? 'skeleton' : 'ask';
}

export const SKELETON_INSTRUCTION =
  'Begin with three to five short questions about missing inputs. Then outline each requested deliverable. '
  + 'Use only supplied details and mark gaps by name, for example [MISSING: opening time]. Do not invent facts.';

/** The instruction with the facts the plan found missing named (labels, never IRIs — the answerer reads the person's terms). */
export function skeletonInstruction(missingLabels: readonly string[]): string {
  const named = missingLabels.filter((l) => l.trim()).map((l) => l.trim());
  return named.length ? `${SKELETON_INSTRUCTION}\n\n(Not given and not produced here: ${named.join(', ')}.)` : SKELETON_INSTRUCTION;
}

/** Would the plan hold (a required input missing), and does this mode answer that with a skeleton? */
export function holdDecision(plan: Pick<OutcomePlanV1, 'missing'>, mode: HoldMode): { wouldHold: boolean; skeleton: boolean } {
  const wouldHold = plan.missing.length > 0;
  return { wouldHold, skeleton: wouldHold && mode === 'skeleton' };
}

export interface OutcomeStepLike { toolId: string; args: Record<string, unknown>; id: string; ref: string }

/**
 * The steps under the hold mode. `ask`: the steps as built (the ask note is in the terminal question). `skeleton`: the
 * steps are built over the plan WITH NOTHING MISSING (so no ask note is written), and the skeleton instruction — naming
 * the missing facts — is put in front of the TERMINAL step's question: that is the step whose outputs the person asked
 * for; an intermediate step's question ("Produce the X this request will need") is left alone, because a chain's
 * producer is not where the gaps are reported. Pure: `build` is `outcomeSteps` (or anything with its shape).
 */
export function stepsUnderHold(plan: OutcomePlanV1, mode: HoldMode, labelOf: (iri: string) => string, build: (plan: OutcomePlanV1) => OutcomeStepLike[]): { steps: OutcomeStepLike[]; skeleton: boolean } {
  const d = holdDecision(plan, mode);
  if (!d.skeleton) return { steps: build(plan), skeleton: false };
  const steps = build({ ...plan, missing: [] });
  const last = steps[steps.length - 1];
  if (!last) return { steps, skeleton: false };
  const question = typeof last.args.question === 'string' ? last.args.question : '';
  const instructed = { ...last, args: { ...last.args, question: `${skeletonInstruction(plan.missing.map(labelOf))}\n\n${question}`.trim(), skeleton: true } };
  return { steps: [...steps.slice(0, -1), instructed], skeleton: true };
}
