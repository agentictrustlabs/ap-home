// ONE CONTRACT FOR EVERY AUTHORITY ACT OUTSIDE THE HARNESS LOOP — spec 450 M14, decision B6 (2026-12-04).
//
// The harness loop records its acts through `harness-audit.ts` (the gate). Everything else this runtime does that is an
// AUTHORITY act — an interactions op that stores, changes or revokes a grant, a wire, a role, a membership or a pairing
// (`audit-classes.ts`), a task admitted at the A2A door under a delegation, a Card Studio approval / signature /
// publication, a post a task rail makes outside its loop — goes through `recordedEffect`, with the SAME contract:
//
//   1. `<kind>.begin` is written to the REQUIRED store before the effect. Not stored ⇒ the effect is NOT run and the
//      caller is told in words (`AUDIT_UNRECORDED_WORDS`). No store bound ⇒ refused the same way (never a weaker sink).
//   2. The effect runs.
//   3. `<kind>.<outcome>` is written. If the effect SUCCEEDED and this cannot be stored, the effect already exists: the
//      result says `effect-uncertain` (`auditUnrecorded`), a loud console line names it, and nothing retries it. A refusal
//      or an error whose record fails is logged loudly and stays what it was.
//
// What a row may hold: ids, addresses, digests, op and skill names, status codes. NEVER a message body, a delegation or
// session token, a key or any other credential — the vault is the record of content (ADR-0055); a digest stands for it.
// The one bounded retry lives in the store (`audit-chain.ts`, review F2); nothing here retries.
import { buildEvent, type AuditEvent, type RequiredAuditSink } from '@agenticprimitives/audit';
import { AUDIT_UNRECORDED_WORDS, AUDIT_UNBOUND_WORDS, AUDIT_ANCHOR_WORDS, AUDIT_OUTCOME_UNRECORDED_WORDS } from './harness-audit.js';

export type Posture = Record<string, string | number | boolean | null>;

export interface RecordedEffectInput {
  /** `null` ⇒ no store bound: refused. */
  sink: RequiredAuditSink | null;
  /** The event-kind prefix, e.g. `interactions.op`, `a2a.ingress`, `studio.act`. */
  kind: string;
  actor: AuditEvent['actor'];
  subject: AuditEvent['subject'];
  correlationId?: string;
  /** Flat, credential-free context (ids, names, digests). */
  context?: Record<string, string | number | boolean | null>;
  posture?: Posture;
  log?: (line: string) => void;
}

export type RecordedOutcome = { outcome: 'success' | 'denied' | 'error'; reason?: string; context?: Record<string, string | number | boolean | null> };

export interface EffectUncertainV1 {
  ending: 'effect-uncertain';
  kind: string;
  words: string;
  error: string;
}

export type RecordedEffectResult<T> =
  | { performed: false; words: string; error: string }
  | { performed: true; value: T; auditUnrecorded?: EffectUncertainV1 };

/** Words for a refusal, chosen from the store's error (anchor broken ⇒ operator repair; unbound; otherwise "try again"). */
export function refusalWords(sink: RequiredAuditSink | null, error: string): string {
  if (!sink) return AUDIT_UNBOUND_WORDS;
  return /chain-anchor/.test(error) ? AUDIT_ANCHOR_WORDS : AUDIT_UNRECORDED_WORDS;
}

async function write(o: RecordedEffectInput, action: string, outcome: AuditEvent['outcome'], extra: { reason?: string; context?: Record<string, string | number | boolean | null> } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!o.sink) return { ok: false, error: 'no audit store bound (OPS + AUDIT_CHAIN)' };
  try {
    await o.sink.write(buildEvent({
      action, outcome, actor: o.actor, subject: o.subject,
      ...(o.correlationId ? { correlationId: o.correlationId } : {}),
      ...(extra.reason ? { reason: extra.reason.slice(0, 500) } : {}),
      context: { ...(o.context ?? {}), ...(extra.context ?? {}) },
      ...(o.posture ? { posture: o.posture } : {}),
    } as Parameters<typeof buildEvent>[0]));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}

/** Record, run, record. See the header for the contract. `thrown` classifies an exception the effect throws (control
 *  flow such as an A2A `AuthRequired` is not an error); the exception is always rethrown unchanged. */
export async function recordedEffect<T>(
  o: RecordedEffectInput,
  effect: () => Promise<T>,
  outcomeOf: (value: T) => RecordedOutcome,
  thrown: (e: unknown) => RecordedOutcome = (e) => ({ outcome: 'error', reason: e instanceof Error ? e.message : String(e) }),
): Promise<RecordedEffectResult<T>> {
  const log = o.log ?? ((l: string) => console.error(l));
  const loud = (event: string, fields: Record<string, unknown>) => log(JSON.stringify({ level: 'error', event: `audit.${event}`, kind: o.kind, subject: o.subject?.id ?? null, ...fields }));
  const begin = await write(o, `${o.kind}.begin`, 'success');
  if (!begin.ok) {
    loud('act-refused', { why: 'begin not recorded', error: begin.error });
    return { performed: false, words: refusalWords(o.sink, begin.error), error: begin.error };
  }
  let value: T;
  try {
    value = await effect();
  } catch (e) {
    const t = thrown(e);
    const w = await write(o, `${o.kind}.${t.outcome === 'success' ? 'done' : t.outcome === 'denied' ? 'refused' : 'error'}`, t.outcome, t);
    if (!w.ok) loud('outcome-unrecorded', { outcome: t.outcome, error: w.error, ending: t.outcome === 'success' ? 'effect-uncertain' : 'unchanged' });
    throw e;
  }
  const r = outcomeOf(value);
  const w = await write(o, `${o.kind}.${r.outcome === 'success' ? 'done' : r.outcome === 'denied' ? 'refused' : 'error'}`, r.outcome, r);
  if (w.ok) return { performed: true, value };
  if (r.outcome !== 'success') { loud('refusal-unrecorded', { outcome: r.outcome, error: w.error }); return { performed: true, value }; }
  loud('outcome-unrecorded', { outcome: r.outcome, error: w.error, ending: 'effect-uncertain' });
  return { performed: true, value, auditUnrecorded: { ending: 'effect-uncertain', kind: o.kind, words: AUDIT_OUTCOME_UNRECORDED_WORDS, error: w.error } };
}

/** SHA-256 of a request body, hex-prefixed — the reference a row keeps instead of the body (which may hold words or a
 *  session). A 32-byte public digest under `requestDigest` (on the chained sink's public-hex allow-list). */
export async function requestDigestOf(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return `0x${[...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
