// THE HARNESS'S REQUIRED AUDIT — aims-w2 H10, audit 2026-12-02 H-6 (runtime half), Ring 0 `createRequiredAuditSink`.
//
// THE SCOPE, EXACTLY. Audited and REQUIRED (a write that is not stored DENIES what it records, with a plain reason):
//   - every MANDATE DECISION the verifier makes for a step (`harness.mandate.accept` / `.approval-required` / `.reject`),
//     before approvals and again after them — an `allow` that could not be recorded becomes a deny (`audit-unrecorded`);
//   - every APPROVAL VERDICT the approval verifier gives (`harness.approval.accept` / `.reject`) — an approval whose
//     acceptance could not be recorded does not count, so the step is not discharged;
//   - every HARNESS act (a step `runUnderMandate` invokes), immediately before its effect (`harness.act.begin`): self-
//     acting, mandated, routed, a hand-off, a compensation — any step whose tool exercises a capability, unless it is a
//     dry run or a replay. Not stored ⇒ nothing is invoked. The five A2A TASK-RAIL skills that post through their own
//     invokers (inbox reply, topic message, consult answer, archetype deliverable, endeavor work/answer) run the SAME
//     gate (`taskRailGate`, B6 closed 2026-12-04): their one post tool is an act (`acts`), recorded before it runs;
//   - every act's RECEIPT (`harness.step.<status>`). If the receipt of an act that RAN cannot be stored, the effect has
//     already left: the run does not become "denied" and is not retried — it ends `effect-uncertain` on its record
//     (`auditUnrecorded`), the reply says so in words, the console says so loudly, and no further act of THIS
//     INVOCATION runs (a parked run that resumes later starts a fresh gate — review F6).
//   - grants issued under delegation (access/vault grants) are ACTS of this runtime and are covered by the rule above.
//     Vault READS under a delegation are recorded where they are enforced — the vault's own required sink (H-6, vault
//     half): the runtime's read is denied when the vault cannot record it, so they are not written twice.
// NOT gated on this store: informational steps (plain reads: their receipts go to the console only), health, the Ask's
// planning and composing turns. The interactions plane, the A2A ingress and the Card Studio record their AUTHORITY ops
// in this same store through `required-audit.ts` (`recordedEffect`), classified in `audit-classes.ts`; their per-site
// `buildAuditSink` rows are telemetry (best effort, kept). An Ask that only talks answers with the audit store down.
//
// REMEDIATION EVENTS (spec 450 §9.1, M14 -01 wording) are written to this store too: `harness.remediation.revocation-
// observed` (a decision or approval refused because a grant was revoked) and `harness.remediation.slot-settled` (an
// uncertain step settled by the principal's answer or by a reader, never by a second effect). They follow a decision
// or an effect that already stands, so a failure to store one is loud and changes nothing.
//
// Every decision event carries `posture` — the chain reads the decision rested on (`chain-state.observationAuditFields` per
// observation in the decision's evidence), the basis (mandate / self / routed / approval) and how many reads there were.
import { buildEvent, type AuditEvent, type AuditSink, type RequiredAuditSink } from '@agenticprimitives/audit';
import { observationAuditFields, type AuthorityObservationV1 } from '@agenticprimitives/chain-state';
import { NotPerformed, type ApprovalVerifier, type MandateDecision, type MandateVerifier, type ReceiptSink, type RunResult, type StepReceipt, type ToolInvoker, type ToolSpec } from '@agenticprimitives/orchestration';

/** The reason a person reads when an act was refused because its record could not be written. */
export const AUDIT_UNRECORDED_WORDS = 'audit-unrecorded: this act was refused because its record could not be written to the audit store — nothing was done. Try again shortly.';
/** …and when the store is not bound at all on this deployment. */
export const AUDIT_UNBOUND_WORDS = 'audit-unrecorded: this deployment has no audit store bound, so it refuses every act — nothing was done.';
/** …and when the chain lost its newest rows (review F1): retrying does not help; an operator must re-anchor it. */
export const AUDIT_ANCHOR_WORDS = 'audit-unrecorded: this deployment\'s audit record needs repair by its operator, so it is refusing every act until then — nothing was done. Trying again will not help until it is repaired.';
/** What a reply adds when an act ran and its receipt could not be recorded. */
export const AUDIT_OUTCOME_UNRECORDED_WORDS = 'it took effect, but its record could not be written to the audit store — it will not be repeated; the operator has been alerted';

export type Posture = Record<string, string | number | boolean | null>;

/** The flat, hashable posture of a mandate decision: each chain read of its evidence, prefixed `o<i>.`. */
export function decisionPosture(decision: MandateDecision | undefined, extra: Record<string, string | number | boolean | null>): Posture {
  const obs = (decision?.evidence?.observations ?? []) as unknown as AuthorityObservationV1[];
  const out: Posture = { ...extra, observations: obs.length };
  obs.forEach((o, i) => {
    let fields: Posture;
    try { fields = observationAuditFields(o); } catch { fields = { kind: String((o as { kind?: unknown }).kind ?? 'unknown'), unreadable: true }; }
    for (const [k, v] of Object.entries(fields)) out[`o${i}.${k}`] = typeof v === 'bigint' ? String(v) : v;
  });
  return out;
}

export interface AuditUnrecordedV1 {
  /** The act ran; whether its record is in the audit store is not known. Never retried; reported. */
  ending: 'effect-uncertain';
  steps: Array<{ stepRef: string; toolId: string; status: string; error: string }>;
  words: string;
}

export interface HarnessAuditGate {
  verifier(v: MandateVerifier): MandateVerifier;
  approvalVerifier(v: ApprovalVerifier): ApprovalVerifier;
  invoke(inner: ToolInvoker, toolOf: (toolId: string) => ToolSpec | undefined): ToolInvoker;
  /** The loop's receipt sink: never throws (an act's effect may already exist). `mirror` gets every receipt, best effort. */
  receiptSink(mirror?: AuditSink): ReceiptSink;
  /** After the loop: an act refused for its record ⇒ `denied` with the plain reason; a receipt of an act that ran and
   *  could not be recorded ⇒ `auditUnrecorded` on the result (`effect-uncertain`), the outcome otherwise unchanged. */
  finish(result: RunResult): RunResult & { auditUnrecorded?: AuditUnrecordedV1 };
  /** True once an act of this run was refused for its record (later acts of the run are refused without trying). */
  readonly refused: boolean;
}

export interface HarnessAuditGateOptions {
  /** The required sink. `null` ⇒ no audit store is bound: every act and every allow is refused (never a weaker sink). */
  sink: RequiredAuditSink | null;
  /** The harness's own agent (the actor of every event). */
  actor: string;
  runRef?: string;
  /** How the run was admitted (`via`), recorded in the posture. */
  via?: string | null;
  log?: (line: string) => void;
  /** Tools that are ACTS though they declare no capability: a task rail's one post tool (it carries no mandate, so it
   *  is not a capability step of the loop — it is still the agent acting for its principal). */
  acts?: ReadonlySet<string>;
}

const isAct = (tool: ToolSpec | undefined, acts?: ReadonlySet<string>): boolean => !!tool?.capability || (!!tool && !!acts?.has(tool.id));
/** A refusal or deny that names a revocation (the chain said the grant is revoked): a remediation event follows it. */
const REVOKED = /revok/i;

export function harnessAuditGate(o: HarnessAuditGateOptions): HarnessAuditGate {
  const log = o.log ?? ((l: string) => console.error(l));
  let refusedWhy: string | null = null;
  let anchorBroken = false;
  const outcomeUnrecorded: AuditUnrecordedV1['steps'] = [];
  const refusedWords = (): string => (!o.sink ? AUDIT_UNBOUND_WORDS : anchorBroken ? AUDIT_ANCHOR_WORDS : AUDIT_UNRECORDED_WORDS);
  const via = o.via ?? null;

  /** Write one REQUIRED event. Resolves true only when it was stored. */
  async function required(e: Omit<AuditEvent, 'id' | 'timestamp'>): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!o.sink) return { ok: false, error: 'no audit store bound (OPS + AUDIT_CHAIN)' };
    try { await o.sink.write(buildEvent(e as Parameters<typeof buildEvent>[0])); return { ok: true }; }
    catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (/chain-anchor/.test(error)) anchorBroken = true;
      return { ok: false, error };
    }
  }
  const loud = (event: string, fields: Record<string, unknown>) => log(JSON.stringify({ level: 'error', event: `harness.audit.${event}`, runRef: o.runRef ?? null, ...fields }));
  /** A remediation event (spec 450 §9.1): it follows something that already stands, so it never changes an outcome. */
  const remediation = async (kind: 'revocation-observed' | 'slot-settled', e: Omit<AuditEvent, 'id' | 'timestamp' | 'action' | 'actor'>) => {
    const w = await required({ ...e, action: `harness.remediation.${kind}`, actor: { type: 'service', id: o.actor } });
    if (!w.ok) loud('remediation-unrecorded', { kind, error: w.error });
  };
  const refuse = (why: string, fields: Record<string, unknown>) => { refusedWhy ??= why; loud('act-refused', { why, ...fields }); };

  return {
    get refused() { return refusedWhy !== null; },

    verifier(v) {
      const wrapped: MandateVerifier = {
        async verify(req) {
          const d = await v.verify(req);
          const stepRef = req.step.stepRef;
          const action = d.decision === 'allow' ? 'harness.mandate.accept' : d.decision === 'deny' ? 'harness.mandate.reject' : 'harness.mandate.approval-required';
          const deny = (why: string): MandateDecision => ({ decision: 'deny', reasons: [{ code: 'audit-unrecorded', message: refusedWords() + (why ? ` (${why})` : '') }], evidence: d.evidence } as MandateDecision);
          if (refusedWhy && d.decision !== 'deny') return deny('an earlier record of this run could not be written');
          const w = await required({
            action, outcome: d.decision === 'deny' ? 'denied' : 'success',
            actor: { type: 'service', id: o.actor }, subject: { type: 'harness-step', id: `${req.step.runRef}:${stepRef}` }, correlationId: req.step.runRef,
            ...(d.decision === 'deny' ? { reason: d.reasons.map((r) => `${r.code}: ${r.message}`).join('; ').slice(0, 500) } : {}),
            context: { toolId: req.step.tool.id, capability: req.step.capability?.id ?? null, risk: req.step.risk, mandateRef: req.presented?.ref ?? null, afterApproval: req.afterApproval, obligations: d.decision === 'deny' ? 0 : d.obligations.length },
            posture: decisionPosture(d, { basis: 'mandate', afterApproval: req.afterApproval, via }),
          });
          if (d.decision === 'deny' && d.reasons.some((r) => REVOKED.test(`${r.code} ${r.message}`))) {
            await remediation('revocation-observed', { outcome: 'denied', subject: { type: 'harness-step', id: `${req.step.runRef}:${stepRef}` }, correlationId: req.step.runRef,
              reason: d.reasons.filter((r) => REVOKED.test(`${r.code} ${r.message}`)).map((r) => `${r.code}: ${r.message}`).join('; ').slice(0, 500),
              context: { toolId: req.step.tool.id, mandateRef: req.presented?.ref ?? null, observedIn: 'mandate-decision' },
              posture: decisionPosture(d, { basis: 'mandate', afterApproval: req.afterApproval, via }) });
          }
          if (w.ok) return d;
          if (d.decision === 'deny') { loud('deny-unrecorded', { stepRef, error: w.error }); return d; }
          refuse('mandate decision not recorded', { stepRef, error: w.error });
          return deny(w.error);
        },
      };
      // The use ledger's hooks pass through untouched (they record WHAT RAN; they decide nothing here).
      if (v.begin) wrapped.begin = (x) => v.begin!(x);
      if (v.complete) wrapped.complete = (x) => v.complete!(x);
      if (v.release) wrapped.release = (x) => v.release!(x);
      return wrapped;
    },

    approvalVerifier(v) {
      return {
        async verify(input) {
          const verdict = await v.verify(input);
          const voice = verdict.valid ? verdict.voice : undefined;
          const w = await required({
            action: verdict.valid ? 'harness.approval.accept' : 'harness.approval.reject', outcome: verdict.valid ? 'success' : 'denied',
            actor: { type: 'service', id: o.actor }, subject: { type: 'approval', id: String(input.record.ref ?? '') },
            ...(verdict.valid ? {} : { reason: verdict.reason.slice(0, 500) }),
            context: { approver: String(input.record.approver ?? ''), obligation: input.obligation.kind, roles: verdict.valid ? (verdict.roles ?? []).join(',') : null },
            posture: { basis: 'approval', voice: voice?.form ?? null, observations: 0, via },
          });
          if (!verdict.valid && REVOKED.test(verdict.reason)) {
            await remediation('revocation-observed', { outcome: 'denied', subject: { type: 'approval', id: String(input.record.ref ?? '') },
              reason: verdict.reason.slice(0, 500), context: { approver: String(input.record.approver ?? ''), observedIn: 'approval-verdict' },
              posture: { basis: 'approval', observations: 0, via } });
          }
          if (w.ok || !verdict.valid) { if (!w.ok) loud('approval-reject-unrecorded', { error: w.error }); return verdict; }
          refuse('approval verdict not recorded', { approver: input.record.approver, error: w.error });
          return { valid: false, reason: `${refusedWords()} (${w.error})` };
        },
      };
    },

    invoke(inner, toolOf) {
      return async (toolId, args, ctx) => {
        const tool = toolOf(toolId);
        if (!isAct(tool, o.acts) || ctx.dryRun) return inner(toolId, args, ctx);
        const stepRef = ctx.step.id ?? `s${ctx.index}`;
        if (refusedWhy) throw new NotPerformed(refusedWords());
        const basis = tool?.selfAuthorized ? 'self' : !tool?.capability ? 'task-rail' : 'mandate-or-routed';
        const w = await required({
          action: 'harness.act.begin', outcome: 'success',
          actor: { type: 'service', id: o.actor }, subject: { type: 'harness-step', id: `${o.runRef ?? 'run'}:${stepRef}` }, correlationId: o.runRef ?? 'run',
          context: { toolId, capability: tool?.capability?.id ?? null, operationId: ctx.operationId, executor: typeof ctx.step.executor === 'string' ? ctx.step.executor : null, planDigest: ctx.planDigest ?? null },
          posture: { basis, observations: 0, via },
        });
        if (!w.ok) { refuse('act record not written', { stepRef, toolId, error: w.error }); throw new NotPerformed(refusedWords()); }
        return inner(toolId, args, ctx);
      };
    },

    receiptSink(mirror) {
      return {
        async record(r: StepReceipt) {
          const event = {
            action: `harness.step.${r.status}`,
            outcome: (r.status === 'denied' ? 'denied' : r.status === 'failed' ? 'error' : 'success') as AuditEvent['outcome'],
            actor: { type: 'service' as const, id: o.actor },
            subject: { type: 'harness-step', id: `${r.runRef}:${r.stepRef}` }, correlationId: r.runRef,
            ...(r.error ? { reason: r.error.slice(0, 500) } : {}),
            context: {
              toolId: r.toolId, risk: r.risk, capability: r.capability?.id ?? null, mandateRef: r.authority?.presentedRef ?? null, via,
              decision: r.authority?.decision.decision ?? null, approvalRecords: (r.approvalRecords ?? []).join(',') || null,
              idempotencyKey: r.idempotencyKey ?? null, outputDigest: r.outputDigest ?? null, attests: r.attests ?? null,
            },
            ...(r.authority ? { posture: decisionPosture(r.authority.decision, { basis: r.authority.presentedRef === 'self' ? 'self' : String(r.authority.presentedRef ?? '').startsWith('routed') ? 'routed' : 'mandate', afterApproval: r.authority.afterApproval, via }) } : {}),
          };
          if (mirror) { try { await mirror.write(buildEvent(event as Parameters<typeof buildEvent>[0])); } catch { /* best effort */ } }
          // A read's receipt is not an authority event: never required, never stored here (an Ask that only talks needs no store).
          // A task rail's post tool is an act although it carries no capability (`acts`), so its receipt is required.
          if (r.risk === 'informational' && !o.acts?.has(r.toolId)) return;
          const w = await required(event);
          // Remediation (spec 450 §9.1): a step settled without acting — by the principal's answer or a reader's — is
          // recorded as such, so an uncertain effect's settlement reconstructs from the audit store alone.
          if (r.reconciled && w.ok) {
            const byPrincipal = (r.observation?.evidence ?? []).some((x) => x.kind === 'principal-attested');
            await remediation('slot-settled', { outcome: 'success', subject: { type: 'harness-step', id: `${r.runRef}:${r.stepRef}` }, correlationId: r.runRef,
              context: { toolId: r.toolId, settledBy: byPrincipal ? 'principal' : 'reader', attests: r.attests ?? null, operationId: (r as { operationId?: string }).operationId ?? null },
              ...(event.posture ? { posture: event.posture } : {}) });
          }
          if (w.ok) return;
          if (r.status === 'executed' || r.status === 'compensated') {
            outcomeUnrecorded.push({ stepRef: r.stepRef, toolId: r.toolId, status: r.status, error: w.error });
            refusedWhy ??= 'the receipt of an act that ran could not be recorded';
            loud('outcome-unrecorded', { stepRef: r.stepRef, toolId: r.toolId, status: r.status, error: w.error, ending: 'effect-uncertain' });
          } else {
            loud('receipt-unrecorded', { stepRef: r.stepRef, toolId: r.toolId, status: r.status, error: w.error });
          }
        },
      };
    },

    finish(result) {
      if (outcomeUnrecorded.length) {
        // The effect exists; its record may not. Said on the receipt (a surface reads `effects`), on the result, in words.
        for (const s of outcomeUnrecorded) {
          const rc = result.receipts.find((x) => x.stepRef === s.stepRef && x.status === s.status);
          if (rc) rc.effects = [...(rc.effects ?? []), { produces: 'audit.record', ok: false, error: `${AUDIT_OUTCOME_UNRECORDED_WORDS} (${s.error})` }];
        }
        const auditUnrecorded: AuditUnrecordedV1 = { ending: 'effect-uncertain', steps: [...outcomeUnrecorded], words: AUDIT_OUTCOME_UNRECORDED_WORDS };
        return { ...result, auditUnrecorded };
      }
      if (refusedWhy) {
        // Nothing ran after the refusal (each later act was refused without trying), so the run is a denial: never
        // `failed` (a caller may retry a failure), never `completed` (the act the person asked for did not happen).
        return { ...result, outcome: 'denied', error: refusedWords() }; // the detail is in the console line
      }
      return result;
    },
  };
}

// ── the task rails (B6) ──────────────────────────────────────────────────────────────────────────────────────────────
/** What a task rail is given to record its act: the REQUIRED store (`null` ⇒ none bound ⇒ the post is refused), whose
 *  agent acts, and the correlation id of the turn (the conversation / question / endeavor it answers). */
export interface TaskRailAuditV1 {
  sink: RequiredAuditSink | null;
  actor: string;
  correlationId: string;
  log?: (line: string) => void;
}

/** The harness gate, applied to a task rail's ONE post tool: recorded before it runs (unrecorded ⇒ nothing is posted),
 *  its receipt required (unrecorded after the post ⇒ `effect-uncertain`, loud, never retried). The rail's message BODY
 *  never enters the store — the gate records the tool id, the turn and the outcome; the vault holds the words. */
export function taskRailGate(rail: string, a: TaskRailAuditV1, tools: readonly ToolSpec[], actTools: readonly string[]) {
  const runRef = `${rail}:${a.correlationId}`;
  const gate = harnessAuditGate({ sink: a.sink, actor: a.actor, runRef, via: `task-rail:${rail}`, acts: new Set(actTools), ...(a.log ? { log: a.log } : {}) });
  return {
    runRef,
    gate,
    /** Wrap the rail's invoker: an act is recorded first, or `NotPerformed` is thrown and the inner invoker never runs. */
    invoke(inner: (toolId: string, args: Record<string, unknown>) => Promise<unknown>): ToolInvoker {
      return gate.invoke((toolId, args) => inner(toolId, args), (id) => tools.find((t) => t.id === id));
    },
    ports: { receiptSink: gate.receiptSink() },
    finish: (r: RunResult) => gate.finish(r),
  };
}
