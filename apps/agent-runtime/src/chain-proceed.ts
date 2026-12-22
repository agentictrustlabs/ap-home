// Apply an optional drafting instruction only to the final consumer of a prior answer.
import type { OutcomeStepLike } from './skeleton-hold.js';

export type ChainProceedMode = 'off' | 'on';
export const CHAIN_PROCEED_MODES: readonly ChainProceedMode[] = ['off', 'on'];

/** The mode this run runs under: a comparison's toggle first, else the deployment's `PLAN_CHAIN_PROCEED_DEFAULT`, else
 *  `off`. An unknown value is `off` — a misspelt knob must never turn the instruction on silently. */
export function chainProceedModeOf(toggle: string | undefined, envDefault: string | undefined): ChainProceedMode {
  const v = (toggle ?? envDefault ?? '').trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

export const CHAIN_PROCEED_INSTRUCTION =
  'Use the prior step to prepare a draft. List assumptions first. Mark unconfirmed details with '
  + '[VERIFY: room availability] and absent data with [MISSING: opening time], adapting the labels to the task. '
  + 'Do not make up facts or treat a draft as authorization. Finish with three to five questions to resolve the gaps.';

/** Is this a CHAIN — a producer step before the terminal one whose output the terminal step consumes? `outcomeSteps`
 *  writes the producer's output as the terminal step's `material` (`{ $ref: 'o<i>.answer' }`), so the test is that ref
 *  naming an EARLIER step — not merely "more than one step": two independent outputs asked side by side are not a chain,
 *  and neither was asked "in the same request as the step before it" in the sense the instruction claims. */
export function isChain(steps: readonly OutcomeStepLike[]): boolean {
  if (steps.length < 2) return false;
  const last = steps[steps.length - 1]!;
  const earlier = new Set(steps.slice(0, -1).map((s) => `${s.ref}.answer`));
  const m = last.args.material;
  const refs = (Array.isArray(m) ? m : m ? [m] : []).map((x) => (x as { $ref?: unknown })?.$ref).filter((r): r is string => typeof r === 'string');
  return refs.some((r) => earlier.has(r));
}

/** A missing input always takes precedence over the optional draft instruction. */
export function chainProceedDecision(steps: readonly OutcomeStepLike[], mode: ChainProceedMode, held: boolean): boolean {
  return mode === 'on' && !held && isChain(steps);
}

/** The steps under the mode: the TERMINAL step's question prefixed with the instruction and marked (`chainProceed: true`
 *  in its args, as the skeleton marks `skeleton: true`); every other step returned as it was. Pure. */
export function stepsUnderChainProceed(steps: OutcomeStepLike[], mode: ChainProceedMode, held: boolean): { steps: OutcomeStepLike[]; chainProceed: boolean } {
  if (!chainProceedDecision(steps, mode, held)) return { steps, chainProceed: false };
  const last = steps[steps.length - 1]!;
  const question = typeof last.args.question === 'string' ? last.args.question : '';
  const instructed = { ...last, args: { ...last.args, question: `${CHAIN_PROCEED_INSTRUCTION}\n\n${question}`.trim(), chainProceed: true } };
  return { steps: [...steps.slice(0, -1), instructed], chainProceed: true };
}
