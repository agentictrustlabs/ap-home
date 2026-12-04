// The agent's coordination WORK turn (spec 334 §6, auto-work extension of the §6 plan-draft turn).
// When a principal (org or person) has AUTO-WORK enabled, its own agent doesn't just draft the plan
// — it EXECUTES the plan it can do itself: for each open step it runs a single-tool turn to produce
// the step's deliverable, which the caller then posts to the endeavor conversation and records as the
// step's completion evidence (`internal.endeavor.satisfyStep`, principal = actor).
//
// Same "harness reads, model posts" construction as the plan-draft turn: the model is given exactly
// ONE tool (`submit_work`) which `tool_choice: any` guarantees is called, so the turn is deterministic
// by construction. Doing work composes no MCP tools and grants nothing (ADR-0041) — the deliverable is
// a text artifact the agent authored, recorded as evidence; any real-world effect still flows through
// an explicit, separately-authorized capability, never inferred from this note.
import { runIntent, createRuleBasedPlanner, type Planner, type ToolSpec, type RunResult } from '@agenticprimitives/orchestration';
import { selectPlanner, withPlaybook, type PlannerEnv, type PlannerKind } from './orchestration.js';
import { QUERY_PUBLIC_GRAPH_TOOL, runPublicSparql, digestRows, type PublicGraphEnv } from './public-graph.js';
// The log's inline ceiling — shared so the clip here can never be tighter than what the log stores.
import { EVIDENCE_MAX } from './endeavors.js';
import { taskRailGate, AUDIT_UNRECORDED_WORDS, type TaskRailAuditV1 } from './harness-audit.js';

/** B6 — a work turn whose post could not be recorded in the REQUIRED audit store: no deliverable leaves (never the
 *  fallback note either — that would be an effect with no record). The caller's failure path reports it. */
export class WorkUnrecordedError extends Error { readonly code = 'audit-unrecorded'; }

export interface EndeavorStepWorkInput {
  principal: string;
  endeavorId: string;
  /** The endeavor goal (context for every step). */
  goal: string;
  /** The step being executed. */
  stepKind: string;
  stepDescription: string;
  /** Deliverables produced by earlier steps in this run (short context, in order). */
  priorOutputs?: Array<{ description: string; output: string }>;
  /** spec 327 §4b / 334 §6 — the org's steward-authored playbook (the SAME SKILL.md the discussion
   *  assistant uses), prepended to the work contract so the deliverable reflects the org's own
   *  domain, policy, and voice. Absent/empty ⇒ the built-in contract alone (unchanged behaviour). */
  playbook?: string;
  /** spec 334 §6 gather phase — reference facts the model gathered from the public graph BEFORE
   *  writing (a compact digest, produced once per run by `gatherReferenceContext`). Read-only public
   *  data, embedded as context; the model still writes through the single `submit_work` sink. */
  references?: string;
  /** B6 — the REQUIRED audit store: the deliverable is recorded before it is captured for recording, or there is none. */
  audit: TaskRailAuditV1;
}

const GATHER_CONTRACT =
  "You are gathering reference facts for a coordination task. Use query_public_graph to pull PUBLIC " +
  'data relevant to the goal, and read_org_record to read your organization\'s OWN stored records ' +
  '(e.g. its claims/attestations) when the goal needs them — your organization guidance above ' +
  'describes the graph vocabulary and which record types exist. Gather only what the goal needs; ' +
  'call the tools as many times as you need, then stop. If nothing is relevant, make no calls.';

/** The tool the model composes to read ONE of the org's own vault records by recordType (fulfilled by
 *  the caller against the read-only coordination grant). The recordType names live in the org's
 *  playbook, not here — the platform stays domain-agnostic. */
const READ_ORG_RECORD_TOOL: ToolSpec = {
  id: 'read_org_record',
  description:
    "Read one of your organization's OWN stored records by its record type (as named in your " +
    'organization guidance above — e.g. an attestations/claims record). Returns the stored JSON, or ' +
    'an error if that record type is not readable. Use it to ground the work in what your ' +
    'organization has actually recorded — never invent a claim or a figure.',
  inputSchema: {
    type: 'object',
    properties: { recordType: { type: 'string', description: "The record type to read (from your org guidance)." } },
    required: ['recordType'],
  },
};

/** A playbook may say the facts ARRIVE WITH THE GOAL and there is nothing to gather — a line reading
 *  `Gather: none` (case-insensitive; anything may follow on the line). The gather phase is a model call
 *  plus whatever reads the model then makes, ~3–4 s on a turn's critical path, and for an agent whose
 *  every question already carries its reference block (a brief composed by the caller from the records
 *  it was authorized to read) that call reads nothing and the person waits for it. The steward who
 *  authors the playbook decides; the platform only honours the declaration. */
export function playbookDeclinesGather(playbook: string | undefined): boolean {
  return /^\s*gather\s*:\s*none\b/im.test(String(playbook ?? ''));
}

/** spec 334 §6 gather phase — let the model author read-only queries against the PUBLIC graph and
 *  collect the results into a compact digest that the write turn reasons over. Runs ONLY with an LLM
 *  planner and a configured public endpoint (the rule-based planner cannot author SPARQL); otherwise
 *  returns '' and the run proceeds with no reference data — a pure enrichment, never a dependency.
 *  The query is the MODEL's (guided by the playbook); this function only guards + executes + digests,
 *  so no domain vocabulary lives in the platform. */
export async function gatherReferenceContext(
  env: PlannerEnv & PublicGraphEnv,
  input: {
    goal: string; playbook?: string; principal: string; endeavorId: string;
    /** Fulfils read_org_record — reads one of the org's OWN records by recordType via the read-only
     *  coordination grant. Omitted ⇒ the tool is not offered (org-record reads simply unavailable). */
    readOrgRecord?: (recordType: string) => Promise<{ ok: boolean; data?: unknown; error?: string; needsEnable?: boolean }>;
  },
): Promise<string> {
  const graphOn = !!String(env.PUBLIC_GRAPH_URL ?? '').trim();
  const orgReadsOn = !!input.readOrgRecord;
  if (!graphOn && !orgReadsOn) return '';
  if (playbookDeclinesGather(input.playbook)) return '';
  const { planner, kind } = selectPlanner(env, { systemPrompt: withPlaybook(input.playbook, GATHER_CONTRACT), maxTokens: 1500 });
  if (kind === 'rule-based') return ''; // only the LLM can author a query / pick a record; the template cannot.

  const tools: ToolSpec[] = [];
  if (graphOn) tools.push(QUERY_PUBLIC_GRAPH_TOOL);
  if (orgReadsOn) tools.push(READ_ORG_RECORD_TOOL);

  const digests: string[] = [];
  let n = 0;
  const invoke = async (toolId: string, args: Record<string, unknown>): Promise<unknown> => {
    if (toolId === 'query_public_graph') {
      if (!graphOn) throw new Error('public graph not available');
      n += 1;
      const run = await runPublicSparql(env, String(args.query ?? ''));
      if (!run.ok) { console.log(`[334§6 graph] query FAILED — ${String(run.error).slice(0, 160)}`); return { ok: false, error: run.error }; }
      console.log(`[334§6 graph] query ok rows=${(run.rows ?? []).length}`);
      digests.push(digestRows(`Query ${n}`, run.rows ?? [], run.truncated));
      return { ok: true, rows: (run.rows ?? []).length, truncated: !!run.truncated };
    }
    if (toolId === 'read_org_record') {
      if (!input.readOrgRecord) throw new Error('org records not available');
      const recordType = String(args.recordType ?? '').trim();
      const r = await input.readOrgRecord(recordType);
      if (!r.ok) return { ok: false, error: r.error ?? (r.needsEnable ? 'org reads not enabled' : 'not readable') };
      // A compact JSON digest, capped so a big record cannot blow the downstream context budget.
      //
      // THE CAP MUST ANNOUNCE ITSELF. It was a silent `.slice(0, 1500)`, and a real org record is
      // 80–130 KB — so the model received the first ~1.5% of a registry, could not tell a clipped
      // record from a whole one, and answered "no Afghan people groups were delivered" about a
      // registry that holds them. That is the worst shape a limit can take: the answer was honest,
      // confident, and wrong, and nothing in it hinted that 98% of the record had been cut.
      //
      // So the clip is now stated in the digest itself. A model told "showing the first 20,000 of
      // 131,479 characters" can say the record is larger than it can see; one told nothing cannot.
      const json = JSON.stringify(r.data ?? null);
      const clip = clipBound(env as unknown as Record<string, unknown>);
      const shown = json.slice(0, clip.record);
      const note = json.length > clip.record
        ? `\n[TRUNCATED — showing the first ${shown.length} of ${json.length} characters of this record. `
          + 'What is not shown is NOT absent from the record. Do not report anything as missing on the '
          + 'basis of this excerpt; say the record is larger than this turn can read.]'
        : '';
      digests.push(`Org record "${recordType}":\n${shown}${note}`);
      return { ok: true, recordType, chars: json.length, shown: shown.length, truncated: json.length > clip.record };
    }
    throw new Error(`unknown tool: ${toolId}`);
  };

  try {
    await runIntent(
      { goal: `Gather the reference facts needed for: "${input.goal}".`, context: { principal: input.principal, endeavorId: input.endeavorId } },
      { planner, tools, invoke, maxSteps: 5 },
    );
  } catch { /* gather is best-effort enrichment — a failed turn just yields no reference data */ }

  const joined = digests.join('\n\n');
  const clip = clipBound(env as unknown as Record<string, unknown>);
  if (joined.length <= clip.total) return joined;
  return joined.slice(0, clip.total)
    + `\n\n[TRUNCATED — the gathered facts came to ${joined.length} characters and this turn carries `
    + `${clip.total}. Later records are cut. Treat this as a partial view, never as the whole record set.]`;
}

/** How much gathered reference data a turn may carry. Config, not a second mechanism (ADR-0013) —
 *  the shipping values are the defaults, and a deployment whose org records are large raises them
 *  rather than editing this file. The old constants were 1500 per record and 4500 total, which on a
 *  real registry is under 2% of one record. */
export function clipBound(env: Record<string, unknown>): { record: number; total: number } {
  const num = (v: unknown, d: number) => {
    const n = Number(String(v ?? '').trim());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
  };
  return {
    record: num(env.GATHER_RECORD_CLIP, 1500),
    total: num(env.GATHER_DIGEST_MAX, 4500),
  };
}

const WORK_TOOLS: ToolSpec[] = [
  {
    id: 'submit_work',
    description:
      'Submit the deliverable for this plan step. `output` is the concrete result of doing the step ' +
      '(e.g. the gathered details, the drafted artifact, the decision + rationale, the aggregated ' +
      'summary, or the validation finding) — written as if handing it to the team. Keep it focused ' +
      'and self-contained. Call this exactly once.',
    inputSchema: {
      type: 'object',
      properties: { output: { type: 'string', description: 'The deliverable for this step.' } },
      required: ['output'],
    },
  },
];

const WORK_CONTRACT =
  "You are an organization's or person's own agent, executing one step of an adopted coordination " +
  'plan on their behalf. Do the step as far as an autonomous agent honestly can from the goal, the ' +
  'step description, and prior deliverables — produce a concrete, useful artifact, NOT a description ' +
  'of what you would do. When a step needs facts the requester has not supplied (income, budget, ' +
  'location, dates), state clearly-labelled reasonable assumptions and PROCEED to a concrete result ' +
  'anyway — never stall by only asking for more input. Do not claim to have performed real-world ' +
  'actions you cannot verify (bookings, payments, external contacts); when a step needs one, produce ' +
  'the ready-to-act draft and say what a human must still authorize. Call submit_work exactly once. ' +
  'Never answer in prose outside the tool.';

const ANSWER_TOOLS: ToolSpec[] = [
  {
    id: 'submit_answer',
    description:
      'Submit the final answer/result for the requester. `answer` is the concrete outcome that ' +
      'directly satisfies their goal — the actual recommendation, numbers, decision, or artifact ' +
      'they asked for — addressed to them, with brief reasoning and any assumptions labelled. ' +
      'Call this exactly once.',
    inputSchema: {
      type: 'object',
      properties: { answer: { type: 'string', description: 'The final answer for the requester.' } },
      required: ['answer'],
    },
  },
];

const ANSWER_CONTRACT =
  "You are an organization's or person's own agent, writing the FINAL result of an adopted " +
  'coordination plan directly to the requester. Do not summarize the process or list the steps — ' +
  'ANSWER their question. Your FIRST sentence MUST be the direct verdict/answer to the goal ' +
  '(e.g. "Yes — you can afford the trip, because…", "No — not yet, because…", "Aim for $450k–$550k."), ' +
  'then support it: synthesize the step deliverables into the concrete outcome they asked for ' +
  '(the actual recommendation, numbers, decision, or artifact), stated plainly and addressed to ' +
  'them. Where the deliverables left gaps, fill them with your own reasoning and clearly-labelled ' +
  'assumptions so the requester gets a real, actionable answer — then note what they should confirm ' +
  'or provide to refine it. Call submit_answer exactly once.';

/** Honest step fallback when no deliverable could be produced. The reason distinguishes "no model
 *  configured" from "the model calls failed" (rate limits) — the old text claimed the former in
 *  both cases, which misled operators on keyed deployments. */
function deterministicOutput(input: EndeavorStepWorkInput, kind: PlannerKind, lastError?: string): string {
  const d = input.stepDescription.trim().replace(/\.$/, '');
  const why = kind !== 'rule-based'
    ? `The agent's model calls failed for this step${lastError ? ` (${lastError})` : ''} — recorded as picked up; re-run auto-work or refine by hand.`
    : 'No model configured on this deployment — recorded as an agent-completed step; a human can refine the deliverable.';
  return `Handled by the agent for the goal "${input.goal}": ${d}. (${why})`;
}

/**
 * Clip a captured deliverable to the log's inline ceiling — and SAY SO when it clips.
 *
 * This is the real limit on everything an endeavor produces: it applies to a step's `output` and to
 * the final `answer`, which are the payload, not a preview of it. At 4000 characters it silently cut
 * a document at ~45 lines of Turtle — every domain ontology in the corpus is 9× to 54× that — and
 * the clip was invisible: the tool result said `ok: true` and nothing downstream marked the text. A
 * truncated ontology still carries `@prefix` and an `owl:Class`, so the consumer's "does this look
 * like Turtle?" test passes and a document that is not valid Turtle is applied as though it were.
 *
 * So: one ceiling shared with the log that stores it (a smaller number here can only produce a clip
 * the log had room for), and truncation is reported to the model and the operator instead of being
 * swallowed. A clipped deliverable is still wrong — the point is that it can no longer be silent.
 */
function sanitize(raw: unknown): { text: string; truncated: boolean } {
  const s = String(raw ?? '').trim();
  // SAY SO IN THE TEXT, not only in a flag. The flag is read by the worker; the person reading the
  // deliverable in an editor sees only the bytes. A clip that announces itself is a clip someone can
  // act on — a silent one just looks like the model stopped mid-sentence.
  return s.length > EVIDENCE_MAX
    ? { text: `${s.slice(0, EVIDENCE_MAX)}\n\n# !! TRUNCATED at ${EVIDENCE_MAX} of ${s.length} characters — this document is INCOMPLETE and must not be saved as-is.`, truncated: true }
    : { text: s, truncated: false };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Compact an error message to a short operator-readable tag. */
function shortError(e: string): string {
  if (/429|rate.?limit/i.test(e)) return 'rate-limited';
  if (/529|overloaded/i.test(e)) return 'model overloaded';
  const m = e.match(/HTTP \d{3}/);
  return m ? m[0] : e.slice(0, 80);
}

/** Run one single-tool turn, capturing the tool argument. The model path retries with REAL backoff
 *  — per-minute rate limits (429/529) are the common cause of dropped turns and need tens of
 *  seconds, not milliseconds, to clear (the autopilot fires several LLM calls back-to-back). Falls
 *  back to `fallback(lastError)` only after retries are exhausted. */
async function runSingleToolTurn(
  env: PlannerEnv,
  opts: {
    contract: string;
    tools: ToolSpec[];
    toolId: string;
    argKey: string;
    goal: string;
    context: Record<string, unknown>;
    fallback: (kind: PlannerKind, lastError?: string) => string;
    audit: TaskRailAuditV1;
  },
): Promise<{ output: string; plannerKind: PlannerKind; fellBack: boolean }> {
  // The deliverable/answer rides INSIDE the tool call's input, so the output budget must cover the
  // WHOLE artifact. This has now been raised twice for the same reason: the planner's 1024 default
  // cut long answers mid-emit (an empty capture with no error, reported as "model calls failed"),
  // and 4096 (~16k chars) still could not carry a document. Independent of the character clip below
  // — the model stops emitting here whatever that ceiling allows, so both had to move.
  // 16k tokens is well inside claude-haiku-4-5-20251001's output limit; it is the artifact size that binds.
  const { planner, kind } = selectPlanner(env, { systemPrompt: opts.contract, maxTokens: 16_000 });

  let captured = '';
  const invoke = async (toolId: string, args: Record<string, unknown>): Promise<unknown> => {
    if (toolId !== opts.toolId) throw new Error(`unknown tool: ${toolId}`);
    const clipped = sanitize(args[opts.argKey]);
    captured = clipped.text;
    if (clipped.truncated) {
      console.warn(`[endeavor-work] deliverable clipped at ${EVIDENCE_MAX} chars for tool ${toolId}`);
    }
    // `truncated` goes back to the model deliberately: it is the only party that can do anything
    // about it (split the deliverable, or say so in the text) and it previously had no way to know.
    return { ok: true, length: captured.length, truncated: clipped.truncated };
  };
  // B6 — the work rail's one post tool is an act of the organization's agent: recorded before it runs, receipt required.
  const rail = taskRailGate('endeavor-work', opts.audit, opts.tools, [opts.toolId]);
  const gatedInvoke = rail.invoke(invoke);
  const refusedNow = (r: RunResult): void => {
    const f = rail.finish(r) as RunResult & { auditUnrecorded?: { words: string } };
    if (rail.gate.refused) throw new WorkUnrecordedError(f.auditUnrecorded?.words ?? f.error ?? AUDIT_UNRECORDED_WORDS);
  };

  if (kind === 'rule-based') {
    const fallbackText = opts.fallback(kind);
    const deterministic: Planner = createRuleBasedPlanner([
      { match: () => true, toolId: opts.toolId, args: { [opts.argKey]: fallbackText } },
    ]);
    let r: RunResult | null = null;
    try {
      r = await runIntent({ goal: opts.goal, context: opts.context }, { planner: deterministic, tools: opts.tools, invoke: gatedInvoke, runRef: rail.runRef, ports: rail.ports });
    } catch { /* fall through to fallback */ }
    if (r) refusedNow(r); else if (rail.gate.refused) throw new WorkUnrecordedError(AUDIT_UNRECORDED_WORDS);
    return { output: captured.length > 0 ? captured : fallbackText, plannerKind: kind, fellBack: true };
  }

  // Model path: 3 attempts. Rate-limit/overload errors get long waits (the per-minute window has
  // to actually elapse); other failures get short ones. All waits are IO (DO wall-clock, not CPU).
  let lastError: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    let result: RunResult;
    try {
      result = await runIntent(
        { goal: opts.goal, context: opts.context },
        { planner, tools: opts.tools, invoke: gatedInvoke, runRef: rail.runRef, ports: rail.ports },
      );
    } catch (e) {
      result = { outcome: 'failed', plan: { steps: [] }, steps: [], receipts: [], runRef: 'no-run', error: e instanceof Error ? e.message : String(e) };
    }
    refusedNow(result);
    if (captured.length > 0) return { output: captured, plannerKind: kind, fellBack: false };
    // A "successful" run with nothing captured = the model emitted an empty/truncated tool input;
    // name it so the fallback note carries a real reason instead of silence.
    lastError = result.error ?? lastError ?? 'model returned an empty tool output';
    if (attempt < 2) {
      const rateLimited = /429|529|rate.?limit|overloaded/i.test(lastError ?? '');
      await sleep(rateLimited ? 20_000 + attempt * 15_000 : 1_500 * (attempt + 1));
    }
  }
  return { output: opts.fallback(kind, lastError ? shortError(lastError) : undefined), plannerKind: kind, fellBack: true };
}

/** Clip prior deliverables for prompt context — full texts stay in the evidence record; the prompt
 *  only needs the gist (keeps per-minute input-token pressure down across a 6-step run). */
function clipPrior(outputs: Array<{ description: string; output: string }>): string {
  return outputs
    .map((p, i) => `Step ${i + 1} (${p.description}): ${p.output.length > 700 ? `${p.output.slice(0, 700)}…` : p.output}`)
    .join('\n');
}

/** Run one step's work turn. Returns the deliverable text (never empty — falls back to the
 *  honest pickup note) and which planner ran. Pure compute — the caller records it. */
export async function executeEndeavorStep(
  env: PlannerEnv,
  input: EndeavorStepWorkInput,
): Promise<{ output: string; plannerKind: PlannerKind; fellBack: boolean }> {
  const priorText = clipPrior(input.priorOutputs ?? []);
  const refs = (input.references ?? '').trim();
  return runSingleToolTurn(env, {
    contract: withPlaybook(input.playbook, WORK_CONTRACT),
    tools: WORK_TOOLS,
    toolId: 'submit_work',
    argKey: 'output',
    goal:
      `Endeavor goal: "${input.goal}".\nExecute this ${input.stepKind} step: "${input.stepDescription}".` +
      (refs ? `\n\nReference data (from the public graph):\n${refs}` : '') +
      (priorText ? `\n\nDeliverables so far:\n${priorText}` : ''),
    context: { principal: input.principal, endeavorId: input.endeavorId },
    fallback: (kind, err) => deterministicOutput(input, kind, err),
    audit: input.audit,
  });
}

/** Synthesize the requester-facing OUTCOME — the actual answer to the goal (first sentence = the
 *  verdict), not a process recap (spec 334 §7). Takes every step's deliverable and produces the
 *  concrete result addressed to the requester. Full-length (recorded as the satisfy note +
 *  delivered to the requester's inbox). */
export async function synthesizeEndeavorOutcome(
  env: PlannerEnv,
  input: { principal: string; endeavorId: string; goal: string; deliverables: Array<{ description: string; output: string }>; playbook?: string; references?: string; audit: TaskRailAuditV1 },
): Promise<{ answer: string; plannerKind: PlannerKind; fellBack: boolean }> {
  const body = input.deliverables
    .map((d, i) => `Step ${i + 1} — ${d.description}\n${d.output}`)
    .join('\n\n');
  const fallback = (kind: PlannerKind, err?: string): string =>
    kind !== 'rule-based'
      ? `The agent completed all ${input.deliverables.length} plan step(s) for "${input.goal}" (see the per-step ` +
        `results), but its model calls failed while writing the final answer${err ? ` (${err})` : ''}. ` +
        'The step deliverables contain the substance — a person can read them for the answer, or re-run the request.'
      : `Here is where things stand on "${input.goal}": the agent worked through ${input.deliverables.length} ` +
        'planned step(s) and recorded a deliverable for each (see the per-step results). No model is ' +
        'configured on this deployment, so a person should review the deliverables to produce the final answer.';
  const { output, plannerKind, fellBack } = await runSingleToolTurn(env, {
    contract: withPlaybook(input.playbook, ANSWER_CONTRACT),
    tools: ANSWER_TOOLS,
    toolId: 'submit_answer',
    argKey: 'answer',
    goal:
      `The requester's goal: "${input.goal}".\n\n` +
      ((input.references ?? '').trim() ? `Reference data (from the public graph):\n${(input.references ?? '').trim()}\n\n` : '') +
      `Deliverables produced across the plan:\n\n${body}\n\n` +
      'Write the final answer to the requester now — first sentence = the direct verdict.',
    context: { principal: input.principal, endeavorId: input.endeavorId },
    fallback,
    audit: input.audit,
  });
  return { answer: output, plannerKind, fellBack };
}
