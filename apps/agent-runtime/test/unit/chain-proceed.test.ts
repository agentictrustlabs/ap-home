// Check the proceed instruction on the terminal step of a chain and the precedence of a skeleton hold.
import { describe, expect, it } from 'vitest';
import { outcomeSteps, type OutcomePlanV1 } from '@agenticprimitives/orchestration';
import { CHAIN_PROCEED_INSTRUCTION, CHAIN_PROCEED_MODES, chainProceedDecision, chainProceedModeOf, isChain, stepsUnderChainProceed } from '../../src/chain-proceed.js';
import { SKELETON_INSTRUCTION, stepsUnderHold } from '../../src/skeleton-hold.js';

const DEADLINE = 'https://x/#OpeningTime';
const INTAKE = 'https://x/#HallAvailability';
const labelOf = (iri: string) => ({ [DEADLINE]: 'opening time', [INTAKE]: 'hall availability' })[iri] ?? iri.split('#').pop()!;
const ASK = 'Find a hall for the workshop and prepare an opening notice.';
const single: OutcomePlanV1 = { kind: 'plan', steps: [{ tool: 'venue.opening.notice' }], satisfied: {}, missing: [], ambiguous: [] };
const chain: OutcomePlanV1 = { kind: 'plan', steps: [{ tool: 'venue.halls.lookup', for: INTAKE }, { tool: 'venue.opening.notice', from: [{ tool: 'venue.halls.lookup', class: INTAKE }] }], satisfied: { [INTAKE]: { step: 'venue.halls.lookup' } }, missing: [], ambiguous: [] };
const heldChain: OutcomePlanV1 = { ...chain, missing: [DEADLINE] };
const sideBySide: OutcomePlanV1 = { kind: 'plan', steps: [{ tool: 'venue.halls.lookup' }, { tool: 'venue.opening.notice' }], satisfied: {}, missing: [], ambiguous: [] };
const build = (p: OutcomePlanV1) => outcomeSteps(p, ASK, labelOf);

describe('the mode', () => {
  it('a comparison\'s toggle first, then the deployment knob, then off — and anything unknown is off', () => {
    expect(chainProceedModeOf('on', undefined)).toBe('on');
    expect(chainProceedModeOf(undefined, 'on')).toBe('on');
    expect(chainProceedModeOf('off', 'on')).toBe('off');
    expect(chainProceedModeOf(undefined, undefined)).toBe('off');
    expect(chainProceedModeOf(undefined, 'yes')).toBe('off');
    expect(CHAIN_PROCEED_MODES).toEqual(['off', 'on']);
  });
  it('asks for a provisional draft with explicit gaps and no authority', () => {
    expect(CHAIN_PROCEED_INSTRUCTION).toContain('List assumptions first');
    expect(CHAIN_PROCEED_INSTRUCTION).toContain('[VERIFY: room availability]');
    expect(CHAIN_PROCEED_INSTRUCTION).toContain('[MISSING: opening time]');
    expect(CHAIN_PROCEED_INSTRUCTION).toContain('Do not make up facts or treat a draft as authorization');
    expect(CHAIN_PROCEED_INSTRUCTION).toContain('three to five questions');
  });
});

describe('what a chain is', () => {
  it('a producer whose output the terminal step consumes; one step or two side by side are not', () => {
    expect(isChain(build(chain))).toBe(true);
    expect(isChain(build(single))).toBe(false);
    expect(isChain(build(sideBySide))).toBe(false);
    expect(isChain([])).toBe(false);
  });
});

describe('the steps under the mode', () => {
  it('a single-step plan is untouched', () => {
    const steps = build(single);
    expect(stepsUnderChainProceed(steps, 'on', false)).toEqual({ steps: build(single), chainProceed: false });
  });
  it('off leaves a chain unchanged', () => {
    expect(stepsUnderChainProceed(build(chain), 'off', false)).toEqual({ steps: build(chain), chainProceed: false });
  });
  it('a two-step chain: the instruction on the terminal step only, marked; the producer never rewritten', () => {
    const r = stepsUnderChainProceed(build(chain), 'on', false);
    expect(r.chainProceed).toBe(true);
    expect(r.steps[0]).toEqual(build(chain)[0]);
    const q = String(r.steps[1]!.args.question);
    expect(q.startsWith(CHAIN_PROCEED_INSTRUCTION)).toBe(true);
    expect(q).toContain(ASK);
    expect(r.steps[1]!.args.chainProceed).toBe(true);
    expect(r.steps[1]!.args.material).toEqual({ $ref: 'o0.answer' });
    expect(String(r.steps[0]!.args.question)).not.toContain(CHAIN_PROCEED_INSTRUCTION);
  });
  it('with the skeleton: one instruction, the skeleton\'s — it wins when a required input is missing', () => {
    const held = stepsUnderHold(heldChain, 'skeleton', labelOf, build);
    expect(held.skeleton).toBe(true);
    expect(chainProceedDecision(held.steps, 'on', heldChain.missing.length > 0)).toBe(false);
    const r = stepsUnderChainProceed(held.steps, 'on', heldChain.missing.length > 0);
    expect(r.chainProceed).toBe(false);
    const q = String(r.steps[1]!.args.question);
    expect(q.startsWith(SKELETON_INSTRUCTION)).toBe(true);
    expect(q).not.toContain(CHAIN_PROCEED_INSTRUCTION);
    expect(r.steps[0]).toEqual(build(heldChain)[0]);
  });
  it('a held chain under ask: the ask note stands alone — "proceed" is never put in front of "ask for it"', () => {
    const held = stepsUnderHold(heldChain, 'ask', labelOf, build);
    const r = stepsUnderChainProceed(held.steps, 'on', heldChain.missing.length > 0);
    expect(r).toEqual({ steps: held.steps, chainProceed: false });
    expect(String(r.steps[1]!.args.question)).toContain('ask for it rather than invent it');
  });
});
