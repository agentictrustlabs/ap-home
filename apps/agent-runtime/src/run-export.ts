// THE RUN, EXPORTED — the app's half of spec 381 (appendix N3).
//
// The projections are the package's (`@agenticprimitives/orchestration` spans.ts, pure and firewalled). This
// file is where they LAND, which is deployment: the provenance record into the acting agent's vault through
// its own effect-write door, and the spans to an OTLP/HTTP collector when this deployment names one.
// Neither is on the run's path — a record that failed to export costs an export, never the run.
import { bundleDigest, ZERO32 } from './receipt-anchor.js';
import { intentDigest } from '@agenticprimitives/delegation';
import type { Hex, Address } from 'viem';
import { estateIdOf } from '@agenticprimitives/estate-projection';
import { isArtifactRef, engagementsOf, assertFirewalled, assertMetricsFirewalled, metricsOf, provenanceOf, runProvenanceRecordKey, spansOf, summarizeOutput, type RunRecordV1, type RunExportReportV1, type RunMetricsV1, type SpanV1 } from '@agenticprimitives/orchestration';
import { agentIri, projectHarnessRunProvenance, toJsonLd, toProvN, type ProvenanceRecordV1, projectPublicProvenance, type PublicProvenanceProjection } from '@agenticprimitives/provenance';
import { RUN_PROVENANCE_CONTEXT, RUN_MEASURES_CONTEXT } from '@agenticprimitives/ontology';
import { measureRun, measuresToJsonLd, runMeasuresRecordKey } from '@agenticprimitives/provenance/observations';
import type { ProvenanceStorePort } from '@agenticprimitives/provenance';
import type { TraceExporterPort } from '@agenticprimitives/orchestration';
import { otlpHttpExporter } from './provenance-bindings.js';

export interface RunExportEnv {
  /** An OTLP/HTTP collector's traces endpoint (`https://…/v1/traces`). Absent ⇒ spans are not sent anywhere. */
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  /** `k=v,k=v` — the collector's headers (an auth token, a dataset). Values are the deployment's secret. */
  OTEL_EXPORTER_OTLP_HEADERS?: string;
  /** RUN-19 (spec 445) — a SECRET of this deployment (>= 16 chars) that keys every exported digest of an agent or argument. */
  EXPORT_DIGEST_SALT?: string;
  /** Spec 390 W4 — the collector's metrics endpoint (`https://…/v1/metrics`). Absent ⇒ metrics are projected and served, not sent. */
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?: string;
  /** Days a run record stays on the agent's task object before the sweep (default 7). The vault copy is the record. */
  HARNESS_RECORD_RETENTION_DAYS?: string;
  /** The chain the agents live on — the provenance graph names them the way the public KB does (spec 389 §2). */
  CHAIN_ID?: string;
  /** Spec 410 §4.4 — this estate's `AgenticGovernance` on `CHAIN_ID`; with it every bundle carries `apexec:estate`
   *  (the estate id), so a record carried into a vault held in another estate still says where the act happened.
   *  Absent ⇒ not stamped, and the report's anchor citation names no estate. */
  AGENTIC_GOVERNANCE?: string;
}

/** Spec 410 §4.4 — the estate this runtime belongs to, as its id; null when the deployment has not declared it. */
export function estateOf(env: Pick<RunExportEnv, 'CHAIN_ID' | 'AGENTIC_GOVERNANCE'>): Hex | null {
  const chainId = Number(env.CHAIN_ID);
  const gov = (env.AGENTIC_GOVERNANCE ?? '').trim();
  if (!Number.isFinite(chainId) || chainId <= 0 || !/^0x[0-9a-fA-F]{40}$/.test(gov)) return null;
  return estateIdOf(chainId, gov.toLowerCase() as Address);
}
/** Spec 410 §4.4 — the vault record that cites where a run's bundle is anchored, beside the bundle. */
export const runAnchorRecordKey = (runRef: string): string => `run.anchor:${runRef}`;

export const DEFAULT_RECORD_RETENTION_DAYS = 7;

/** The declared retention: the DO copy's life, and where the durable half lives. */
export function recordRetention(env: RunExportEnv): { doDays: number; vaultRecord: string } {
  const n = Number(env.HARNESS_RECORD_RETENTION_DAYS);
  return { doDays: Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_RECORD_RETENTION_DAYS, vaultRecord: 'run.provenance:<runRef>' };
}

/** Spec 389 — THE RECORD AS A GRAPH: the structural view `provenanceOf` extracts (digests, verdicts, the chain
 *  by reference — never arguments, results or words), projected by the Ring-0 provenance projector into the
 *  same PROV-O / P-Plan record an Endeavor leaves, serialized as JSON-LD under the published context. What
 *  lands in the vault is a document a stock PROV tool loads unchanged. */
export async function provenanceRecordOf(env: Pick<RunExportEnv, 'CHAIN_ID' | 'AGENTIC_GOVERNANCE'>, agent: string, record: RunRecordV1): Promise<{ graph: ProvenanceRecordV1; chainId?: number }> {
  const view = await provenanceOf(record, agent);
  const chainId = Number(env.CHAIN_ID);
  const known = Number.isFinite(chainId) && chainId > 0 ? { chainId } : {};
  // Spec 410 §4.4 — the estate the run was performed in, from THIS deployment: the record may be carried elsewhere.
  const estate = estateOf(env);
  return { graph: projectHarnessRunProvenance({ ...view, ...known, ...(estate ? { estate } : {}) }), ...known };
}
/** Spec 398 §5.2 — THE INSPECTOR'S VIEW: the same structural record (`RunProvenanceV1`), as records rather than as a
 *  graph — outcome, artifacts, decisions, per-step authority, effects, bill — for a surface that orders it
 *  artifact-first. Never the arguments, results or words: the firewall is the same one the graph passes. */
/**
 * WHAT A STEP ASKED FOR AND WHAT CAME BACK — spec 438 §13, for the ASKER'S OWN inspector and nowhere else.
 *
 * This deliberately does NOT live in `provenanceOf`. That projection is the durable, exportable, graph-shaped
 * record, and it is content-free on purpose: a counterparty's address, a payment memo and an organization's
 * name must not ride into every vault copy and every PROV graph of a run (its own test asserts exactly that).
 * The inspector is a different read with a different reader — the person whose run it was, holding their own
 * record — so the content is added HERE, at the view, and goes no further.
 *
 * Bounded even so. The arguments are the planner's own and small by construction, but "by construction" is not
 * a guarantee: a pasted document reaching an argument would otherwise be copied into every inspector read.
 * Long strings are truncated with their true length said; a nested value is replaced by its shape. The result
 * is SUMMARISED by the same rule the flow trace uses — counts, flags and sources, never the rows, because the
 * rows are the artifact's job and belong behind the offload threshold.
 */
function boundedArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args).slice(0, 24)) {
    if (typeof v === 'string') out[k] = v.length > 240 ? `${v.slice(0, 240)}\u2026 (${v.length} chars)` : v;
    else if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = `array of ${v.length}`;
    else if (typeof v === 'object') out[k] = `object{${Object.keys(v as object).slice(0, 8).join(',')}}`;
    else out[k] = String(v);
  }
  return out;
}

export async function provenanceViewOf(env: Pick<RunExportEnv, 'CHAIN_ID'>, agent: string, record: RunRecordV1, opts: { full?: boolean } = {}): Promise<Omit<Awaited<ReturnType<typeof provenanceOf>>, 'modelCalls'> & { modelCalls?: Array<NonNullable<Awaited<ReturnType<typeof provenanceOf>>['modelCalls']>[number] & { stepRef?: string; failed?: boolean }>; chainId?: number; bill?: RunRecordV1['bill']; canceled?: RunRecordV1['canceled']; plannedSteps?: number; operational?: RunRecordV1['operational']; work?: RunRecordV1['work'] }> {
  const view = await provenanceOf(record, agent);
  const chainId = Number(env.CHAIN_ID);
  // Spec 418 §3 — the inspector nests a skill's model call under its STEP: the view's calls are the record's, in order,
  // so each keeps the step it names and whether it failed (ids and a flag; the graph projection is unchanged).
  const calls = view.modelCalls?.map((m, i) => { const r = record.modelCalls?.[i]; return { ...m, ...(r?.stepRef ? { stepRef: r.stepRef } : {}), ...(r?.failed ? { failed: true } : {}) }; });
  // Spec 438 §13 — the step's own substance, for the asker's inspector. Joined by `stepRef` from the record
  // this view was built from, so a step the projection carries but the record does not is left alone.
  const byRef = new Map(record.steps.map((s) => [s.stepRef, s]));
  const steps = view.steps.map((st) => {
    const s = byRef.get(st.stepRef);
    if (!s) return st;
    const output = summarizeOutput(s.result);
    return {
      ...st,
      ...(Object.keys(s.args ?? {}).length ? { args: boundedArgs(s.args) } : {}),
      ...(output && Object.keys(output).length ? { output } : {}),
      // THE WHOLE RESULT, on request, for the reader who already may see this run. A judge comparing a count
      // to its source needs the rows, not the summary — the summary is for a person's eye. Still the asker's
      // own view and nothing else: the durable provenance never carries this, and the route that serves this
      // view already refused anyone who was not the asker or the custodian.
      ...(opts.full && s.result !== undefined && !isArtifactRef(s.result) ? { result: s.result } : {}),
    };
  });
  return { ...view, steps, ...(calls ? { modelCalls: calls } : {}), ...(Number.isFinite(chainId) && chainId > 0 ? { chainId } : {}), ...(record.bill ? { bill: record.bill } : {}), ...(record.canceled ? { canceled: record.canceled } : {}), plannedSteps: record.plan.steps.length, ...(record.operational ? { operational: record.operational } : {}), ...(record.work ? { work: record.work } : {}) };
}
/** Spec 414 A2 — THE RUN'S MEASUREMENTS: numbers from its trace alone (the same structural view the graph is made from,
 *  plus the record's plan size, bill and replans), as one DQV record under the published context. Descriptive; no words. */
export async function measuresOf(env: Pick<RunExportEnv, 'CHAIN_ID'>, agent: string, record: RunRecordV1): Promise<{ count: number; doc: Record<string, unknown> }> {
  const view = await provenanceOf(record, agent);
  const chainId = Number(env.CHAIN_ID);
  const agentId = agentIri(agent, Number.isFinite(chainId) && chainId > 0 ? chainId : undefined);
  const ms = measureRun({
    runRef: record.runRef, outcome: record.outcome, endedAt: view.endedAt,
    ...(record.receivedAt ? { startedAt: new Date(record.receivedAt).toISOString() } : {}),
    stepsPlanned: record.plan.steps.length,
    steps: view.steps.map((s) => ({ stepRef: s.stepRef, status: s.status, ...(s.startedAt ? { startedAt: s.startedAt } : {}), ...(s.endedAt ? { endedAt: s.endedAt } : {}), ...(s.authority ? { authority: { decision: s.authority.decision, afterApproval: s.authority.afterApproval } } : {}), ...(s.observation ? { observation: { outcome: s.observation.outcome } } : {}), ...(record.steps.find((x) => x.stepRef === s.stepRef)?.replayed ? { replayed: true } : {}) })),
    modelCalls: (record.modelCalls ?? []).map((m) => ({ ...(m.stepRef ? { stepRef: m.stepRef } : {}), ...(m.tokensIn !== undefined ? { tokensIn: m.tokensIn } : {}), ...(m.tokensOut !== undefined ? { tokensOut: m.tokensOut } : {}) })),
    ...(record.bill ? { vaultCalls: record.bill.vaultCalls } : {}),
    replans: record.events.filter((e) => e.type === 'PlanRefused' && (e as { replanning?: boolean }).replanning).length,
    engagements: engagementsOf(record).length,
  });
  const doc = measuresToJsonLd(record.runRef, ms, { context: RUN_MEASURES_CONTEXT['@context'] as unknown as Record<string, unknown>, agentIri: agentId, runtimeIri: `urn:ap:prov:runtime:${agentId}`, at: new Date(record.at).toISOString() });
  return { count: ms.length, doc };
}
export async function provenanceGraphOf(env: Pick<RunExportEnv, 'CHAIN_ID' | 'AGENTIC_GOVERNANCE'>, agent: string, record: RunRecordV1): Promise<Record<string, unknown>> {
  const { graph, chainId } = await provenanceRecordOf(env, agent, record);
  return toJsonLd(graph, { context: RUN_PROVENANCE_CONTEXT['@context'] as unknown as Record<string, unknown>, ...(chainId ? { chainId } : {}) });
}
/** Spec 389 W3 — the same record in PROV-N, for a reader or a tool that wants provenance and not JSON. */
export async function provenanceProvNOf(env: Pick<RunExportEnv, 'CHAIN_ID' | 'AGENTIC_GOVERNANCE'>, agent: string, record: RunRecordV1): Promise<string> {
  const { graph, chainId } = await provenanceRecordOf(env, agent, record);
  return toProvN(graph, chainId ? { chainId } : {});
}
/** Spec 389 W3 — WHERE A RUN'S PROVENANCE IS (PROV-AQ `hasProvenance`): the agent whose vault holds it and the
 *  record key. A reference, never the record: resolving it takes that agent's grant (ADR-0055). */
export function hasProvenanceRef(agent: string, runRef: string): { agent: string; recordType: string; public: { route: string; agent: string; runRef: string } } {
  // Spec 395 — where ANYONE may read the run's ANCHORED OUTCOMES (digests and ids through the S1 firewall): the
  // acting agent's own public route. A holder of a receipt verifies by recomputation; nothing private is served.
  return { agent: agent.toLowerCase(), recordType: runProvenanceRecordKey(runRef), public: { route: '/provenance/public', agent: agent.toLowerCase(), runRef } };
}

/** Spec 395 — the run's anchored outcomes, safe for anyone: one row per step that left a chain transaction, every
 *  row through the S1 firewall; the rest refused by name. Served without a session; the private graph is not. */
export async function publicProvenanceOf(env: Pick<RunExportEnv, 'CHAIN_ID'>, agent: string, record: RunRecordV1): Promise<PublicProvenanceProjection> {
  const { graph } = await provenanceRecordOf(env, agent, record);
  return projectPublicProvenance(graph);
}

/** Spec 390 W4 — the firewalled metrics of a record: four instruments, one delta point each per attribute set. */
export function firewalledMetrics(record: RunRecordV1): RunMetricsV1 {
  const m = metricsOf(record);
  assertMetricsFirewalled([...m.runs, ...m.verdicts, ...m.stepDuration, ...m.modelCalls, ...m.vaultCalls], record);
  return m;
}

/** The firewalled spans of a record — what `/harness/spans` serves and the collector receives. */
export async function firewalledSpans(record: RunRecordV1, env?: Pick<RunExportEnv, 'EXPORT_DIGEST_SALT'>): Promise<SpanV1[]> {
  // RUN-19 (spec 445) — every agent / argument digest in an exported trace is KEYED with the deployment's own salt, so an
  // exported trace does not name its parties to whoever holds a list of addresses. Unset ⇒ unsalted (as before), said in
  // the owner actions; a salt, once set, stays for as long as exports must join.
  const salt = env?.EXPORT_DIGEST_SALT?.trim();
  const spans = await spansOf(record, salt ? { digestSalt: salt } : {});
  assertFirewalled(spans, record);
  return spans;
}

export interface RunExportDeps {
  /** Spec 414 §5 — where the record is KEPT: the acting agent's vault in this deployment (`vaultProvenanceStore`,
   *  over its own effect-write door, ADR-0055); any conforming binding elsewhere. Absent ⇒ not kept, said. */
  store?: ProvenanceStorePort;
  /** Spec 414 §5 — where firewalled spans and metrics GO: OTLP/HTTP by default (`otlpHttpExporter`). */
  exporter?: TraceExporterPort;
  /** Spec 406 W2 — anchor the bundle's digest on chain from the runtime's harness agent; absent ⇒ not anchored, said. */
  anchor?: (digest: Hex, intentDigest: Hex, mandateRef: Hex) => Promise<{ txHash: Hex; registry: Address; anchoredBy: Address; chainId?: number }>;
  fetch?: typeof fetch;
}

export type RunExportReport = RunExportReportV1;

/** Export one finished run: provenance to the vault, spans to the collector (when one is named). */
export async function exportRun(env: RunExportEnv, deps: RunExportDeps, agent: string, record: RunRecordV1): Promise<RunExportReport> {
  const recordType = runProvenanceRecordKey(record.runRef);
  const report: RunExportReport = { at: Date.now(), provenance: { written: false, recordType }, spans: { count: 0, sent: false } };
  // The durable half, into the vault of the agent whose authority was spent — through ITS door, under ITS grant.
  let prov: Record<string, unknown> | null = null;
  if (deps.store) {
    try {
      prov = await provenanceGraphOf(env, agent, record);
      const out = await deps.store.put({ agent, key: recordType }, prov);
      report.provenance.written = out.ok;
      if (!out.ok) report.provenance.error = out.error;
    } catch (e) { report.provenance.error = e instanceof Error ? e.message : String(e); }
  } else report.provenance.error = 'no vault write door';
  // Spec 406 W2 — THE ANCHOR: the bundle's digest on chain, bound to the intent and the mandate, from the harness agent.
  // Every finished run, transaction of its own or not. A failure is said on the report; the record stands.
  if (deps.anchor) {
    try {
      const digest = bundleDigest(prov ?? (await provenanceGraphOf(env, agent, record)));
      const mandateRef = (record.presented?.[0]?.ref as Hex | undefined) ?? ZERO32;
      const out = await deps.anchor(digest, intentDigest(record.intent as never) as Hex, /^0x[0-9a-f]{64}$/i.test(mandateRef) ? mandateRef : ZERO32);
      report.anchor = { digest, registry: out.registry, anchoredBy: out.anchoredBy, txHash: out.txHash, ...(out.chainId ? { chainId: out.chainId } : {}) };
      // Spec 410 §4.4 — THE CITATION, beside the bundle: a bundle cannot carry its own digest's anchor, and a Home in
      // another estate needs to know WHICH chain to ask. Chain-qualified registry + the estate; a claim about where
      // to look, verified by recomputing the digest and reading the registry there.
      if (deps.store) {
        const recordType = runAnchorRecordKey(record.runRef);
        const estate = estateOf(env);
        const cite = { runRef: record.runRef, digest, registry: out.chainId ? `eip155:${out.chainId}:${out.registry}` : out.registry, anchoredBy: out.anchoredBy, txHash: out.txHash, ...(estate ? { estate } : {}) };
        try {
          const w = await deps.store.put({ agent, key: recordType }, cite);
          report.anchorRecord = { written: w.ok, recordType, ...(!w.ok ? { error: w.error } : {}) };
        } catch (e) { report.anchorRecord = { written: false, recordType, error: e instanceof Error ? e.message : String(e) }; }
      }
    } catch (e) { report.anchor = { error: e instanceof Error ? e.message : String(e) }; }
  }
  // Spec 414 A2 — THE MEASUREMENTS, beside the provenance, through the same store. A refusal is said on the report.
  if (deps.store) {
    const recordType = runMeasuresRecordKey(record.runRef);
    try {
      const { count, doc } = await measuresOf(env, agent, record);
      const w = await deps.store.put({ agent, key: recordType }, doc);
      report.measures = { written: w.ok, recordType, count, ...(!w.ok ? { error: w.error } : {}) };
    } catch (e) { report.measures = { written: false, recordType, count: 0, error: e instanceof Error ? e.message : String(e) }; }
  }
  // The spans — firewalled BEFORE the port, carried by whichever binding this deployment names.
  const exporter = deps.exporter ?? otlpHttpExporter(env, deps.fetch ?? fetch);
  try {
    const spans = await firewalledSpans(record, env);
    report.spans.count = spans.length;
    const out = await exporter.exportTraces(spans);
    report.spans.sent = out.sent;
    if (out.error) report.spans.error = out.error;
  } catch (e) { report.spans.error = e instanceof Error ? e.message : String(e); }
  // Spec 390 W4 — the metrics, the same way: projected and firewalled, sent only where this deployment says.
  try {
    const m = firewalledMetrics(record);
    const points = m.runs.length + m.verdicts.length + m.stepDuration.length + m.modelCalls.length;
    report.metrics = { points, sent: false };
    const out = await exporter.exportMetrics(m);
    report.metrics.sent = out.sent;
    if (out.error) report.metrics.error = out.error;
  } catch (e) { report.metrics = { points: 0, sent: false, error: e instanceof Error ? e.message : String(e) }; }
  return report;
}
