// Schema checks for authored rubric and outcome examples. No job submission or scoring.
import { validateRubricV1, type RubricV1 } from './rubric-judge.js';

export interface OutcomeGoldCaseV1 { plan: string[]; missing?: string[]; behaviour?: 'clarify' | 'several' }
export interface OutcomeGoldV1 { type: 'ap.outcome-gold.v1'; replaySetDigest: string; note?: string; references?: string; cases: Record<string, OutcomeGoldCaseV1> }

export interface RubricsV1 { type: 'ap.rubrics.v1'; replaySetDigest: string; cases: Record<string, RubricV1> }
/** The rubrics, checked: the record type, the digest (rubrics for THIS set), each case a case of the set, each rubric sound. */
export function validateRubrics(raw: unknown, setDigest: string, intentIds: ReadonlySet<string>): { ok: true; rubrics: RubricsV1 } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'rubrics: an ap.rubrics.v1 record is required' };
  const g = raw as Partial<RubricsV1>;
  if (g.type !== 'ap.rubrics.v1') return { ok: false, error: 'rubrics: type must be ap.rubrics.v1' };
  if (g.replaySetDigest !== setDigest) return { ok: false, error: `rubrics: rubrics for ${String(g.replaySetDigest)}, not this set (${setDigest})` };
  if (!g.cases || typeof g.cases !== 'object' || Array.isArray(g.cases)) return { ok: false, error: 'rubrics: cases must map a case id to its rubric' };
  const cases: Record<string, RubricV1> = {};
  for (const [id, r] of Object.entries(g.cases)) {
    if (!intentIds.has(id)) return { ok: false, error: `rubrics: ${id} is not a case of this set` };
    const v = validateRubricV1(r); if (!v.ok) return { ok: false, error: `rubrics: ${id}: ${v.error}` };
    cases[id] = v.rubric;
  }
  return { ok: true, rubrics: { type: 'ap.rubrics.v1', replaySetDigest: setDigest, cases } };
}

/** W2 — the outcome gold, checked: the record type, the digest (gold for THIS set), and each case's shape; a case the set
 *  does not have is refused by name (gold for a case that never runs is a typo nobody would see). */
export function validateOutcomeGold(raw: unknown, setDigest: string, intentIds: ReadonlySet<string>): { ok: true; gold: OutcomeGoldV1 } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'outcomeGold: an ap.outcome-gold.v1 record is required' };
  const g = raw as Partial<OutcomeGoldV1>;
  if (g.type !== 'ap.outcome-gold.v1') return { ok: false, error: 'outcomeGold: type must be ap.outcome-gold.v1' };
  if (g.replaySetDigest !== setDigest) return { ok: false, error: `outcomeGold: gold for ${String(g.replaySetDigest)}, not this set (${setDigest})` };
  if (!g.cases || typeof g.cases !== 'object' || Array.isArray(g.cases)) return { ok: false, error: 'outcomeGold: cases must map a case id to { plan, missing?, behaviour? }' };
  for (const [id, c] of Object.entries(g.cases)) {
    if (!intentIds.has(id)) return { ok: false, error: `outcomeGold: ${id} is not a case of this set` };
    if (!c || typeof c !== 'object' || !Array.isArray(c.plan) || c.plan.some((p) => typeof p !== 'string' || !p)) return { ok: false, error: `outcomeGold: ${id}: plan must be a list of capability ids` };
    if (c.missing !== undefined && (!Array.isArray(c.missing) || c.missing.some((m) => typeof m !== 'string'))) return { ok: false, error: `outcomeGold: ${id}: missing must be class IRIs` };
    if (c.behaviour !== undefined && c.behaviour !== 'clarify' && c.behaviour !== 'several') return { ok: false, error: `outcomeGold: ${id}: behaviour must be clarify or several` };
  }
  return { ok: true, gold: g as OutcomeGoldV1 };
}
