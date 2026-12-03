// THE ASK — one conversation with the agent whose realm you are standing in (spec 350 §3.5 / §3.6).
//
// The Ask does what the buttons do. Where a settings ceremony collects its inputs in a form and then acts,
// the Ask acts and asks for what it turns out to need — a name, the credential that will custody what it
// makes, a signature, or the AUTHORITY nobody has granted yet. Four replies, and the panel renders each:
//
//   answer              — it only had to read
//   authority_required  — the plan reached a step nobody authorized. The agent says exactly what would
//                         have to be signed; the person signs a MANDATE (one capability, one parent, THIS
//                         ask, one hour) with the credential that custodies the parent, and we come back.
//   prompt              — the tool needs something. `credential` fields are answered HERE, from the
//                         connected session — the person is never asked which key they are holding.
//   done                — it happened; the receipts say under what authority.
//
// WHO IS ASKED vs WHOSE AUTHORITY. The addressee is the realm you are standing in (the workspace switcher's
// active agent). The authority is whatever the step names — the parent whose namespace the action enters:
// a team's workspace, an organization's person. They are usually the same agent and never assumed to be.
// The mandate is signed by the credential that custodies the DELEGATOR, which for everything a person
// steward does is their own credential (an SA validates its custodians' signatures, ERC-1271).
import { stepApprovalDigests, stepApprovalOf, stepApprovalWords, type StepApprovalOffer } from '../lib/step-approval';
import type { RunDoorView, VariantView, ModelCallView, EngagementView, RunOperationalView, TurnCallsSource } from './run-trace-view';
import { createPublicClient, decodeFunctionData, hashTypedData, http, parseAbi } from 'viem';
import { buildApproveHashCall, readCustodyEpoch } from '@agenticprimitives/agent-account';
import {
  buildDigestBindingCaveat, capabilityHandler, hashDelegation, paymentHandler, ROOT_AUTHORITY,
  type Caveat, type Delegation, type MandateRequirementV1,
} from '@agenticprimitives/delegation';
import type { Address, Hex } from '@agenticprimitives/types';
import { CHAIN, CHAIN_ID, CONTRACTS, CONTRACTS_GENERATION } from '../lib/chain';
import { toWire, type DelegationWire } from '../lib/delegation';
import { ensureCsrfToken, csrfHeaders, invalidateCsrfCache } from '../csrf';
import type { SignHash } from './resolution';
import type { AskCredential } from '../components/portal/ask/credential';

/** Is the Ask available on the deployment this build targets? It needs the harness, and the harness needs
 *  `DigestBindingEnforcer` — the caveat that binds a mandate to ONE request. Absent (Base Sepolia today)
 *  ⇒ there is no Ask surface at all, rather than a button that asks for authority nothing can bound. */
export function askIsAvailable(): boolean {
  return !/^0x0{40}$/i.test(CONTRACTS.digestBindingEnforcer ?? '');
}

/** A field the agent wants filled. `credential` is filled by this surface, never shown to the person. */
export interface AskField {
  name: string;
  label: string;
  type: 'text' | 'address' | 'number' | 'boolean' | 'choice' | 'credential';
  required?: boolean;
  /** For `choice`. `hint` is what tells two candidates apart — kind, address, where they are known from. */
  choices?: Array<{ value: string; label: string; hint?: string }>;
  /** The listed candidates are not the only answers — the surface must also accept a typed one. */
  allowOther?: boolean;
  pattern?: string;
  hint?: string;
}

/** A follow-up the agent suggests when a question has no good answer on hand. Prefilled, never sent. */
export interface AskSuggestion { label: string; message: string }

export type AskPrompt =
  | { kind: 'data'; stepRef: string; toolId: string; prompt: string; fields: AskField[] ; suggest?: AskSuggestion }
  | { kind: 'signature'; stepRef: string; toolId: string; prompt: string; digest: Hex; signer: string; payload?: unknown }
  | { kind: 'confirmation'; stepRef: string; toolId: string; prompt: string; summary: unknown }
  /** Spec 448 rule 4 — the step may have acted and nobody can tell: only the person says whether it happened. Her answer
   *  names THIS prompt (`uncertainty`), or it is not taken. */
  | { kind: 'effect-uncertain'; stepRef: string; toolId: string; prompt: string; operationId: string; ledger: 'held' | 'done'; why: string; uncertainty: string; reason?: string };

/** One step showing its work: which tool ran, how it read the question, and what it sent. */
export interface AskEvidence {
  toolId: string;
  interpretation?: string;
  query?: string;
  count?: number;
  /** What a keyword search looked for — the difference between "none exist" and "no name matched". */
  searched?: string;
  reason?: string;
}

export type AskReplyVariant =
  | { kind: 'answer'; text: string; runRef: string;
      /** Spec 361 — the structured result, when THIS surface supplied the plan. A screen renders rows;
       *  parsing the composed sentence would make it disagree with the record eventually. */
      results?: Array<{ toolId: string; result: unknown }>;
      /** Spec 402 W4 — APPS INSIDE THE ASK: the answered read's RESULT component (from its contract) and which step it is over. */
      interaction?: { result?: string; navigationTarget?: string; toolId?: string };
      /** Spec 402 W1b — a memory the agent PROPOSES from what the person said about herself; one click, nothing written until then. */
      next?: { capability: string; args: Record<string, unknown>; words: string; why?: string };
      /** HOW IT KNOWS. When a step wrote a query to answer, the query comes back with the answer —
       *  otherwise "the directory does not list any organizations" and "I searched names for the word
       *  'organizations' and matched none" are the same sentence to a reader, and only one of them is
       *  true (spec 357 §4). Display only; it decides nothing. */
      evidence?: AskEvidence[] }
  | { kind: 'authority_required'; runRef: string; requirement: MandateRequirementV1; delegate: Address; delegator: Address; capability: string; stepRef: string; summary: string;
      /** Spec 402 W4 — the required capability's REVIEW component, rendered before she signs. */
      interaction?: { review?: string; navigationTarget?: string };
      /** What the ASKER is to the delegator, derived by the agent from evidence the chain confirms
       *  (spec 353 S5). It explains; it never decides — custody at grant time does that. */
      /* `claimed` (spec 445, audit RUNC-2): only the asker's OWN record says they belong; the organization holds
         none of them. Rendered as not a member — no "Ask a steward" — and `because` says whose record it is. */
      standing?: { relation: 'self' | 'steward' | 'member' | 'claimed' | 'none'; because: string; canGrant: boolean };
      note?: string;
      /** Spec 361 I4 — other digests the act needs from the SAME delegator; approveHash'd with the
       *  mandate's in one userOp (one signature). */
      alsoApprove?: { purpose: string; digest: `0x${string}` }[];
      /** aims-w2 H12 point 7 — what her approval of THIS step binds, offered so her one operation approves it with the
       *  mandate. The Home computes its digest itself (`stepApprovalDigests`) under the mandate digest it computed. */
      stepApproval?: StepApprovalOffer;
      /** What the words became. "send nathan a message" is authorized against an ADDRESS; this is where a
       *  person sees which one, before they sign rather than after. */
      parties?: Array<{
        arg: string; raw: string; agent: string; label?: string; hint?: string;
        /** Spec 363 — why a party was DECIDED rather than asked, in the deciding rule's own words. */
        because?: string; ruleId?: string;
        /** Spec 445 §3.6 — what stands behind a party that is NOT a link the person holds: a registry name she
         *  typed in full, or a choice she confirmed before (spec 385). Absent ⇒ found in her own tier. Data for
         *  the preview; `hint` already carries the words. */
        evidence?: 'typed-public-name' | 'confirmed';
      }> }
  | { kind: 'prompt'; runRef: string; resumeToken: string; prompt: AskPrompt }
  /** Spec 374 — the run waits on ANOTHER agent's steward; not resumable here. `on` is where it waits. */
  | { kind: 'waiting'; runRef: string; stepRef: string; text: string; on: { agent: string; name?: string; runRef: string }; spoken?: string }
  | { kind: 'done'; runRef: string; result: unknown; receipts: unknown[];
      /** Spec 367 §6 — what the act ESTABLISHED: a submission is said as a submission, never as the outcome. */
      fulfillment?: { capability: string; established: 'lookup' | 'submission' | 'authoritative'; evidence?: string; words: string };
      /** Spec 361 — where the outcome lives, from the acted capability's CONTRACT (never a hand-kept
       *  capability→route table here). Resolved through the app's interaction registry. */
      interaction?: { result?: string; navigationTarget?: string };
      /** Spec 360 — what FOLLOWED the act, and whether it reached anyone. Shown, always: a receipt that
       *  could not be delivered is the difference between "they were told" and "they will never know". */
      effects?: Array<{ produces: string; ok: boolean; error?: string }>;
      /** Spec 363 W6 — what was DECIDED for the person on the way here, and on what basis. */
      decisions?: Array<{ point: string; ruleId: string; arg: string; chose: string; because: string }>;
      /** Spec 366/376 — steps another agent did: routed to its subject, or HANDED to a specialist under a child mandate. */
      routed?: Array<{ agent: string; name?: string | null; observedVia?: string; runRef?: string; childRef?: string; receipts?: number; /** Spec 383 W2 — the standing the receiver's receipt names: for whom, by whom, under which steward wire (digest). */ standing?: { relation: string; subject: string; principal: string; because: string; wireRef?: string } }>;
      /** Spec 368 §3 — what MAY FOLLOW: a compiled command the agent proposes (e.g. "invite Bob to your
       *  household as spouse" after a household note). A proposal only — confirming it runs a new turn
       *  that asks for its own authority. */
      next?: { capability: string; args: Record<string, unknown>; words: string; why?: string } }
  | { kind: 'refused'; runRef: string; outcome: string; error: string; receipts: unknown[]; /** e.g. 'session_leaf_required' (a lapsed Home session leaf) */ reason?: string };

/** Spec 367 wave 1 — what the planner actually received on this turn (mirror of the a2a `PlannerTraceV1`). Display only. */
export interface PlannerTrace {
  planner: string;
  /** Spec 377 — the concrete model that planned (`openai/gpt-oss-120b`), when a model did. */
  model?: string;
  toolsExposed: string[];
  playbook: { archetypeId: string; archetypeVersion: string; digest: string } | null;
  /** Why there is no playbook, when the reason is that its record could not be READ (runtime, 2026-10-13).
   *  `playbook: null` has four causes and this screen used to render all four as "none (bare harness)". */
  playbookUnreadable?: string;
  /** aims-w2 H7 — the record exists and was refused (runtime); rendered by `playbookSentence`, never as "none". */
  playbookRefused?: { reason: string; detail: string; missingAdapters?: string[] };
  playbookMissingAdapters?: string[];
  promptDigest: string;
  examplesRendered: number;
  admission: Array<{ refused: Array<{ code: string; message: string; stepIndex?: number; toolId?: string }>; replanned: boolean }>;
  plan: Array<{ toolId: string; args: Record<string, unknown> }>;
  bindings: Array<{ arg: string; raw: string; agent: string; label?: string; source: string; because?: string }>;
  surface?: { realm?: string; capabilities?: number; channel?: 'text' | 'voice' };
  recalledTurns?: number;
  /** How much of the playbook's instructions the planner was shown (the doctrine of the whole). */
  instructionsRendered?: { chars: number; of: number };
  /** A provider's prompt budget and every named part dropped to meet it, in order (spec 377). */
  promptBudget?: { tokens: number; estimated: number; trimmed: string[] };
  /** Spec 418 §3 — the turn's operations, as the runtime measured them: every structured model call (the selection judge,
   *  a skill's answer under its step), ms per runtime stage, the time spent choosing and what the selection arm decided
   *  (kept loose: every arm has its own shape — `turnSelectionOf` reads it), the skill stage, and reported usage. */
  structuredCalls?: TurnCallsSource['structuredCalls'];
  stages?: Record<string, number>;
  selectionMs?: number;
  selection?: { approach: string } & Record<string, unknown>;
  skillStage?: string;
  plannerUsage?: { tokensIn: number; tokensOut: number };
  composeUsage?: { tokensIn: number; tokensOut: number };
  quality?: TurnCallsSource['quality'] & { scores?: Record<string, number>; score?: number };
}

/** Spec 377 — one model the agent OFFERS for an Ask: the provider id a turn names, the words the picker
 *  shows, the concrete model behind it, and whether it is the one a turn gets when it names none. */
export interface AskModelOption { id: string; label: string; model: string; free: boolean; default: boolean }
export type AskReply = AskReplyVariant & {
  plannerTrace?: PlannerTrace;
  /** Spec 369 — what a VOICE says for this reply, decided by the agent (markdown stripped, addresses named;
   *  authority and signatures are read, never answered). */
  spoken?: string;
};

/** Spec 361 I5 — THE DRAFT: a suspended run's sentence, plan and answers, as a screen reads them. */
export interface RunDraft { runRef: string; addressee: string; message: string; plan?: { steps: Array<{ toolId: string; args: Record<string, unknown> }> }; supplied: SuppliedInput[]; awaiting: { kind: string; prompt: string; stepRef: string } | null; presentedCount: number }
export async function readDraft(session: { token: string }, addressee: string, runRef: string): Promise<RunDraft | null> {
  const r = await fetch(`/a2a/harness/run?session=${encodeURIComponent(session.token)}&addressee=${addressee.toLowerCase()}&runRef=${encodeURIComponent(runRef)}`, { credentials: 'include' });
  const b = (await r.json().catch(() => ({}))) as RunDraft & { ok?: boolean };
  return r.ok && b.ok ? b : null;
}

/** Answers carried into the next turn of the SAME ask. */
export interface SuppliedInput {
  stepRef: string;
  data?: Record<string, unknown>;
  signature?: { digest: string; signer: string; signature: string; payload?: unknown };
  confirmed?: boolean;
  /** Spec 448 rule 4 — her answer to an effect-uncertain park. */
  effect?: 'present' | 'absent';
  /** Spec 448 rule 8 — which prompt a `confirmed` / `effect` answer answers. */
  answers?: string;
}

/**
 * THE ANSWER NAMES THE PROMPT (spec 448 rules 4 and 8; I6). A yes to an outbound step's confirmation is a yes to the
 * disclosure that card showed — sent as the agent asked (`summary.confirmWith`, i.e. `data.disclosure`); a bare
 * `confirmed: true` is not taken for it and the run asks again. An answer to an effect-uncertain park names that
 * park's `uncertainty`. Pure: what the surface sends, never a gate.
 */
export function answerForPrompt(prompt: AskPrompt, stepRef: string, effect?: 'present' | 'absent'): SuppliedInput {
  if (prompt.kind === 'effect-uncertain') {
    if (effect !== 'present' && effect !== 'absent') throw new Error('say whether it happened');
    return { stepRef, effect, answers: prompt.uncertainty };
  }
  const confirmWith = prompt.kind === 'confirmation' ? (prompt.summary as { confirmWith?: { data?: Record<string, unknown> } } | null)?.confirmWith : undefined;
  return { stepRef, confirmed: true, ...(confirmWith?.data && typeof confirmWith.data === 'object' ? { data: confirmWith.data } : {}) };
}

/**
 * The state one ask carries between turns.
 *
 * Spec 350 W3 made most of it the AGENT'S to remember: once a run has suspended, the agent holds the
 * question, the mandate and every answer under `runRef`, and a resume needs only the runRef plus what is
 * new. So `resumable` marks the point where this surface stops re-sending the mandate — it is authority,
 * and authority sitting in browser memory across turns is a window nobody needed to leave open.
 *
 * What does NOT change: a resume is a full re-run through every gate. The agent re-plans the stored
 * question, re-verifies the stored mandate on chain, re-applies the ladder and re-checks the approval,
 * every turn. The checkpoint carries inputs, never conclusions.
 */
/** What THIS app can carry to completion, and where the person is standing. The agent narrows what it
 *  offers to this — it can never widen it, and naming a capability does not permit it (the mandate still
 *  decides). Sent so a plan is never made of steps this surface has no ceremony for. */
export interface AskSurface {
  capabilities?: string[];
  ceremonies?: string[];
  /** Where the person is standing — NOT what they are to it. Standing (steward, member, role) is the
   *  agent's to derive from vault and chain: an app that asserts it is supplying an authorization claim,
   *  which is the pattern ADR-0041 forbids (spec 353 §4). */
  realm?: { kind?: 'person' | 'org' | 'service' };
  /** Spec 361 I6 — the entity selected on the screen the Ask was opened from (a checked reference). */
  selection?: { entity?: string; kind?: string; label?: string; filter?: Record<string, string>; draftRunRef?: string };
}

/**
 * WHAT THIS SURFACE CAN RENDER — the Home's half of the scope, and the honest half.
 *
 * The flyout collects data fields, a confirmation, and a signature from the connected credential. It has
 * nowhere to collect a SECOND PARTY's approval, so it does not claim one. A capability whose ceremonies
 * include `approval` is therefore not offered here — correctly: a plan that reaches it would suspend on a
 * prompt this surface cannot answer, after the person has already been asked for everything else.
 */
export const HOME_CEREMONIES = ['data', 'confirmation', 'signature'] as const;

/** One agent's published Ask vocabulary. Disclosure only — every id still needs a mandate. */
/** Spec 367 §7 — one field of the command behind a capability, typed by the ontology class its contract gave it. */
export interface CommandField { name: string; label: string; kind: 'agent' | 'amount' | 'text' | 'flag' | 'asset'; required: boolean; types?: string[]; acceptsEmail?: boolean; hint?: string }
export interface AskVocabularyEntry {
  id: string; description?: string; riskTier: string; ceremonies: string[]; label?: string; fields?: CommandField[];
  /** Spec 398 §7.2 — how many times the act may land for one request (the retry affordance), from the contract. */
  idempotency?: 'one-per-request' | 'one-per-resource-version' | 'replay-safe';
  /** Spec 398 §7.2 — the closed kind of what comes back. */
  resultKind?: 'artifact' | 'receipt' | 'membership' | 'message' | 'decision' | 'listing';
}

/**
 * The scope this surface declares: the INTERSECTION of what the agent publishes and what this app can
 * finish (spec 353 S2/S4).
 *
 * Generated, never hand-kept. A curated list here would be a fourth place capability ids live, and the
 * one that silently shrinks what a person can do when somebody forgets to add to it. If the vocabulary
 * cannot be read we send NO capability list at all — silence is correctly not a narrowing (a surface that
 * has not said what it can do is not narrowed by its silence), so a fetch failure costs honesty, never
 * function.
 */
const vocabularyMemo = new Map<string, { at: number; caps: AskVocabularyEntry[]; models: AskModelOption[] }>();
const VOCABULARY_TTL_MS = 5 * 60_000;

/** One read of the vocabulary endpoint, memoised: the capabilities AND the models offered ride together. */
async function readVocabulary(agent?: string): Promise<{ caps: AskVocabularyEntry[]; models: AskModelOption[] } | null> {
  const memoKey = (agent ?? '').toLowerCase();
  const cached = vocabularyMemo.get(memoKey);
  if (cached && Date.now() - cached.at < VOCABULARY_TTL_MS) return cached;
  try {
    const r = await fetch(`/a2a/harness/vocabulary${memoKey ? `?agent=${memoKey}` : ''}`);
    if (!r.ok) return null;
    const body = (await r.json()) as { capabilities?: AskVocabularyEntry[]; models?: AskModelOption[] };
    if (body.capabilities) {
      const entry = { at: Date.now(), caps: body.capabilities, models: Array.isArray(body.models) ? body.models : [] };
      vocabularyMemo.set(memoKey, entry);
      return entry;
    }
  } catch { /* no vocabulary ⇒ no commands to offer; the sentence path still works */ }
  return null;
}

/** The agent's published vocabulary entries (with command fields), memoised like `homeScope`. */
export async function homeVocabulary(agent?: string): Promise<AskVocabularyEntry[]> {
  return (await readVocabulary(agent))?.caps ?? [];
}

/** Spec 377 — the models the agent OFFERS for an Ask. Empty ⇒ the agent names none (the picker is not
 *  shown and a turn names no model; the deployment default runs). Shares the vocabulary read. */
export async function homeModels(agent?: string): Promise<AskModelOption[]> {
  return (await readVocabulary(agent))?.models ?? [];
}

export async function homeScope(
  realm?: { kind?: 'person' | 'org' | 'service' },
  /** The agent being asked. When given, the published vocabulary is narrowed to its assigned archetype
   *  (spec 354 §4.4 / K5) — the classification vocabulary is `app ∩ this agent's definition capabilities`.
   *  Memoised per agent, because two agents on the same Home publish different vocabularies. */
  agent?: string,
  /** Spec 361 I6 — what is selected on the screen, so a party the sentence did not name can be filled from it. */
  selection?: AskSurface['selection'],
): Promise<AskSurface> {
  const ceremonies = [...HOME_CEREMONIES];
  const surface: AskSurface = { ceremonies, ...(realm ? { realm } : {}), ...(selection ? { selection } : {}) };
  try {
    // Cache-first, and the cache holds the canonical answer rather than a cheaper substitute for it
    // (ADR-0013). A capability list changes when the agent is redeployed, so minutes is the right
    // granularity — and a stale list can only ever narrow, never widen, what the agent will do.
    const memoKey = (agent ?? '').toLowerCase();
    const cached = vocabularyMemo.get(memoKey);
    const fresh = cached && Date.now() - cached.at < VOCABULARY_TTL_MS ? cached.caps : null;
    if (fresh) {
      const renders = new Set<string>(ceremonies);
      return { ...surface, capabilities: fresh.filter((c) => (c.ceremonies ?? []).every((x) => renders.has(x))).map((c) => c.id) };
    }
    const read = await readVocabulary(agent);
    if (!read) return surface;
    const renders = new Set<string>(ceremonies);
    const usable = read.caps.filter((c) => (c.ceremonies ?? []).every((x) => renders.has(x)));
    // An empty intersection is a real answer and must not read as "no scope declared": send the empty
    // list, and the agent offers nothing rather than everything.
    return usable.length || read.caps.length ? { ...surface, capabilities: usable.map((c) => c.id) } : surface;
  } catch {
    return surface;
  }
}

export interface AskTurnState {
  /** Spec 369 — the words arrived by voice (the agent's own transcript). Trace only. */
  channel?: 'text' | 'voice';
  message: string;
  addressee: Address;
  surface?: AskSurface;
  /** Spec 361 I4 / 367 §7 — a SCREEN's own plan: the command it knows, with the person's words as arguments.
   *  Sent on the first turn only; a resume carries the runRef and the agent holds the plan. */
  plan?: { steps: Array<{ toolId: string; args: Record<string, unknown> }> };
  /** Perf (2026-10-02) — this caller reads the structured `results` and never shows the composed sentence,
   *  so the agent skips the composer LLM for an informational reply (the rows ride back regardless). Set it
   *  on a screen's data read; NEVER on the conversation, which shows the prose. Honoured only with `plan`. */
  rowsOnly?: boolean;
  runRef: string;
  presented: DelegationWire | null;
  supplied: SuppliedInput[];
  /** Set once the agent has checkpointed this run: later turns send the runRef and the new answers only. */
  resumable?: boolean;
  /** Spec 377 — the provider the person chose for this conversation (`AskModelOption.id`). Sent on EVERY
   *  turn of a run so a resume composes with it too. Absent ⇒ the agent's default. */
  model?: string;
}

/** An unfinished run on the agent being asked, that this person may pick up (spec 350 W3). A handle and
 *  what it waits for — never the mandates, which only a resume hands back. */
export interface UnfinishedRun { runRef: string; message: string; awaiting: { kind: string; prompt: string; stepRef: string } | null; updatedAt: number }

async function post(body: unknown): Promise<{ ok: boolean; reply?: AskReply; resumable?: boolean; error?: string; detail?: string; waiting?: string; unfinishedRuns?: UnfinishedRun[]; unfinishedTotal?: number }> {
  // Spec 402 W3 — the person's zone rides on every turn: a routine's clock ("every Monday at 8") is read in her day.
  const tz = ((): string | undefined => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
  return postA2a('/a2a/harness/ask', tz && body && typeof body === 'object' ? { tz, ...(body as Record<string, unknown>) } : body) as never;
}

/** Spec 385 W2 — one remembered choice: for THIS word, filling THIS argument of THIS capability, the person
 *  once picked THIS agent. Evidence the resolver cites ("remembered: you chose … for this before"), never a
 *  grant; shown so it can be cleared. `capabilityWords` is the agent's phrase for the capability. */
/** `context` = the room the choice was made in (spec 385 W2); absent = made at home. It is part of the memory's key. */
export interface RememberedChoice { word: string; capability: string; capabilityWords: string; arg: string; agent: string; label?: string; at: string; runRef?: string; context?: string }

/** The person's own remembered choices — theirs alone, whatever room they are asking in. */
export async function listConfirmations(session: { token: string }): Promise<RememberedChoice[]> {
  const out = (await postA2a('/a2a/harness/confirmations', { session: session.token })) as { ok?: boolean; entries?: RememberedChoice[] };
  return out.ok ? out.entries ?? [] : [];
}

/** Spec 402 W1 — one remembered FACT: what the person's agent knows about them, in their words, dated, with who said it. */
export interface RememberedFact { id: string; fact: string; learnedAt: string; source: 'you' | 'agent' | 'connector'; saidAs?: string; runRef?: string; from?: string; tags?: string[] }

/** What the person's agent remembers about them — theirs alone. */
export async function listFacts(session: { token: string }): Promise<RememberedFact[]> {
  const out = (await postA2a('/a2a/harness/memory', { session: session.token })) as { ok?: boolean; entries?: RememberedFact[] };
  return out.ok ? out.entries ?? [] : [];
}
/** The same read, with the reason when it could not be made (a grant that predates the scope says `record_scope_denied`). */
export async function listFactsOrWhy(session: { token: string }): Promise<{ ok: true; entries: RememberedFact[] } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/memory', { session: session.token })) as { ok?: boolean; entries?: RememberedFact[]; error?: string; detail?: string };
  return out.ok ? { ok: true, entries: out.entries ?? [] } : { ok: false, error: out.detail ?? out.error ?? 'memory could not be read' };
}
/** Forget one remembered fact; a receipt that cited it keeps its citation. */
export async function forgetFact(session: { token: string }, id: string): Promise<{ ok: true; entries: RememberedFact[] } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/memory/forget', { session: session.token, id })) as { ok?: boolean; entries?: RememberedFact[]; error?: string };
  return out.ok ? { ok: true, entries: out.entries ?? [] } : { ok: false, error: out.error ?? 'the fact could not be forgotten' };
}

/** Spec 394 — one standing instruction: in THIS room (`any` or an organization's address), when the person does THIS act,
 *  THIS argument defaults to THIS agent unless they say otherwise. Evidence the resolver cites (`standing`), never a
 *  grant; shown so it can be cleared. */
export interface StandingInstruction { context: string; capability: string; capabilityWords: string; arg: string; value: string; label?: string; saidAs?: string; at: string; runRef?: string }

/** The person's own standing instructions — theirs alone, whatever room they are asking in. */
export async function listInstructions(session: { token: string }): Promise<StandingInstruction[]> {
  const out = (await postA2a('/a2a/harness/instructions', { session: session.token })) as { ok?: boolean; entries?: StandingInstruction[] };
  return out.ok ? out.entries ?? [] : [];
}

/** Clear one standing instruction; the next act of that kind, in that room, asks for the argument again. */
export async function forgetInstruction(session: { token: string }, scope: { context: string; capability: string; arg: string }): Promise<{ ok: true; entries: StandingInstruction[] } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/instructions/forget', { session: session.token, scope })) as { ok?: boolean; entries?: StandingInstruction[]; error?: string };
  return out.ok ? { ok: true, entries: out.entries ?? [] } : { ok: false, error: out.error ?? 'the instruction could not be cleared' };
}

/** Clear one remembered scope; the next ask of that word, in that place, asks again. Returns what remains. */
export async function forgetConfirmation(session: { token: string }, scope: { word: string; capability: string; arg: string; context?: string }): Promise<{ ok: true; entries: RememberedChoice[] } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/confirmations/forget', { session: session.token, scope })) as { ok?: boolean; entries?: RememberedChoice[]; error?: string };
  return out.ok ? { ok: true, entries: out.entries ?? [] } : { ok: false, error: out.error ?? 'the choice could not be cleared' };
}

/**
 * Spec 369 — THE AGENT HEARS. The recording goes to the asker's own agent, which transcribes it biased by what
 * it knows about them and repairs the names it can prove; the words come back to be SEEN, then sent through
 * `ask()` like typed ones. Audio is processed and discarded on the agent. A failure is said, never papered
 * over by the browser's recognizer (ADR-0013).
 */
export async function hear(session: { token: string }, addressee: string, audioBase64: string, mime: string): Promise<
  { ok: true; transcript: string; heard: string; repairs: Array<{ from: string; to: string }> } | { ok: false; error: string }
> {
  const res = await postA2a('/a2a/harness/hear', { session: session.token, addressee: addressee.toLowerCase(), audio: audioBase64, mime, language: (typeof navigator !== 'undefined' ? navigator.language : 'en').split('-')[0] }) as
    { ok: boolean; transcript?: string; heard?: string; repairs?: Array<{ from: string; to: string }>; error?: string; detail?: string };
  if (!res.ok || typeof res.transcript !== 'string') return { ok: false, error: res.detail ?? res.error ?? 'the agent could not hear that' };
  return { ok: true, transcript: res.transcript, heard: res.heard ?? res.transcript, repairs: res.repairs ?? [] };
}

/** Warm the agent's ear for this asker while the mic is still open — the vocabulary reads cost seconds the
 *  recording hides; fire-and-forget, a failure costs nothing but a slower first hearing. */
export function warmHearing(session: { token: string }, addressee: string): void {
  void postA2a('/a2a/harness/hear', { session: session.token, addressee: addressee.toLowerCase(), warm: true }).catch(() => undefined);
}

export async function postA2a(path: string, body: unknown): Promise<Record<string, unknown>> {
  const send = async () => {
    await ensureCsrfToken();
    return fetch(path, {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', ...csrfHeaders() },
      body: JSON.stringify(body),
    });
  };
  let r = await send();
  // A REJECTED TOKEN IS RECOVERABLE, and it must be recovered here. A stale one — a cookie left by the
  // apex host, a server-side rotation — made every ask fail with "csrf invalid" and stay failed, because
  // nothing ever asked for a new one. This is a bounded retry of the SAME request after re-minting, not a
  // second mechanism (ADR-0013): one more attempt, then the error stands.
  if (r.status === 403) {
    invalidateCsrfCache();
    r = await send();
  }
  return (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as never;
}

/** Spec 350 W3 — the runs parked on an agent that this person may pick up, with what each waits for and where it
 *  came from (a committed step names its endeavor and step). Never the mandates. */
export interface ParkedRun { runRef: string; message: string; awaiting?: { kind: string; prompt: string; stepRef: string } | null; updatedAt: number; /** the state the runtime projected (398 §5.1) */ state?: string; origin?: { endeavorId?: string; stepId?: string; principal?: string; commitmentRef?: string } }
/** Spec 381 W3 — one span of a run's provenance, as the Worker exports it after the firewall (ids and named
 *  attributes only; no bodies, no keys). A link names a span of ANOTHER run in the same trace (a hand-off). */
export interface SpanRow {
  traceId: string; spanId: string; parentSpanId?: string; name: string; kind: string;
  startMs: number; endMs: number; status: string; attributes: Record<string, string | number | boolean>;
  links?: Array<{ traceId: string; spanId: string; attributes?: Record<string, string | number | boolean> }>;
}
export interface RunProvenance { spans: SpanRow[]; retention?: unknown; exporter?: string; export?: unknown }

/** Spec 381 W3 — one finished run of an agent, as the record listing carries it (no mandates, no events). */
export interface RunRecordRow {
  runRef: string; at: number; outcome: string; steps: number; receipts: number;
  /** When the ask arrived (ms), and the turn's operations (spec 418 §3) — for the threads' totals. */
  receivedAt?: number; operational?: RunOperationalView;
  /** Spec 414 A1 / 415 A3 — the trace facts the listing carries, for the run list's facets and threads. */
  door?: RunDoorView; variant?: VariantView; modelCalls?: ModelCallView[];
  engaged?: Array<{ capability: string; effect: string }>;
  skills?: string[]; tools?: string[];
  /** Spec 398 §5.3 — the run was stopped by the person who could resume it, after `afterSteps` completed steps. */
  canceled?: { at: number; by: string; afterSteps: number; note?: string };
  /** Spec 438 §3 — the Endeavor this run was part of. A REFERENCE, never authority, and ABSENT is the honest
   *  value: a run that named no work has none, and a retry does not inherit its predecessor's. */
  work?: { endeavorId: string; commitmentId?: string; planStepId?: string };
  intent: { goal: string; context?: Record<string, unknown> };
  export?: { ok?: boolean; where?: string; error?: string } | null;
}

/** Spec 381 W3 — the runs this person asked of an agent (theirs to look back on; the Worker refuses others'). */
export async function listRunRecords(session: { token: string }, addressee: Address): Promise<{ records: RunRecordRow[]; retention?: unknown }> {
  const out = (await postA2a('/a2a/harness/records', { session: session.token, addressee })) as { ok?: boolean; records?: RunRecordRow[]; retention?: unknown };
  return out.ok ? { records: out.records ?? [], retention: out.retention } : { records: [] };
}

/** Spec 381 W3 — WHAT MY AGENT DID, from the vault: the spans of one run the person asked for, read back under
 *  their session (the Worker refuses a run that was not theirs). The same bytes an OTLP exporter would carry. */
/** Spec 395 — the run's PUBLIC projection: its anchored outcomes (digests and ids through the S1 firewall), readable by
 *  anyone with no session. What a counterparty holding a receipt can verify against; nothing the run was about. */
export interface AnchoredOutcome { '@id': string; run: string; anchoredBy: string; assurance: string; receiptDigest?: string; chainDigest?: string; intentDigest?: string; playbook?: string; capability?: string; completionState: string; endedAt?: string }
/** Spec 406 W2 — the RUN's anchor: its PROV bundle's digest in the ReceiptAnchorRegistry, from the harness agent. */
export interface RunAnchor { digest: string; registry: string; anchoredBy: string; txHash?: string; chainId?: number }
/** Spec 410 §4.4 — the CITATION beside a carried bundle: where it is anchored (chain-qualified) and in which estate.
 *  Present when the act was performed in another estate than the one this Home's runtime reads. */
export interface RunAnchorCitation { digest?: string; registry?: string; anchoredBy?: string; estate?: string; txHash?: string }
export async function fetchPublicProvenance(agent: Address, runRef: string): Promise<{ rows: AnchoredOutcome[]; refused: Array<{ activity: string; reason: string }>; anchor?: RunAnchor; citation?: RunAnchorCitation; note?: string } | { error: string }> {
  const out = (await postA2a('/a2a/provenance/public', { agent, runRef })) as { ok?: boolean; error?: string; rows?: AnchoredOutcome[]; refused?: Array<{ activity: string; reason: string }>; anchor?: RunAnchor; citation?: RunAnchorCitation; note?: string };
  return out.ok ? { rows: out.rows ?? [], refused: out.refused ?? [], ...(out.anchor ? { anchor: out.anchor } : {}), ...(out.citation ? { citation: out.citation } : {}), ...(out.note ? { note: out.note } : {}) } : { error: out.error ?? 'the public projection could not be read' };
}

/** Spec 389 W3 — THE RUN AS A PROV GRAPH: the JSON-LD document the agent's vault holds (rebuilt from the record), or
 *  PROV-N, read back under the person's session. `hasProvenance` names where the durable copy is. */
export async function fetchProvenance(session: { token: string }, addressee: Address, runRef: string, format: 'jsonld' | 'prov-n' = 'jsonld'): Promise<{ text: string; hasProvenance?: { agent: string; recordType: string } } | { error: string }> {
  const out = (await postA2a('/a2a/harness/provenance', { session: session.token, addressee, runRef, format })) as { ok?: boolean; error?: string; provenance?: unknown; provN?: string; hasProvenance?: { agent: string; recordType: string } };
  if (!out.ok) return { error: out.error ?? 'the provenance could not be read back' };
  return { text: format === 'prov-n' ? String(out.provN ?? '') : JSON.stringify(out.provenance, null, 2), ...(out.hasProvenance ? { hasProvenance: out.hasProvenance } : {}) };
}

/** Spec 398 §5.2 — THE INSPECTOR'S RECORD: what the run left, decided, spent authority on and cost, per step —
 *  digests, verdicts and names, never arguments or words (the same firewall the PROV graph passes). */
export interface RunInspectorStep {
  stepRef: string; toolId: string; capability?: { id: string; action: string }; risk?: string; status: string;
  startedAt?: string; endedAt?: string;
  authority?: { presentedRef: string | null; decision: string; afterApproval: boolean; chain?: { depth: number; chainDigest: string; accountabilityRoot: string; actingAgent: string } };
  actor?: { rootPrincipal?: string; originatingAgent?: string; actingAgent: string };
  receiptDigest?: string; txHash?: string; delegatedTo?: string; delegatedToRun?: string;
  artifact?: { recordType: string; digest: string; bytes: number };
  effects?: Array<{ produces: string; ok: boolean }>;
  decisions?: Array<{ point: string; ruleId: string }>;
  errorClass?: string;
  /** Spec 410 §2 — what the adapter saw: which end committed this and the provider's own reference. */
  observation?: { outcome: 'attempted' | 'accepted' | 'committed' | 'confirmed'; providerRef?: string; observedAt: string };
  /** Spec 414 A1 — the SKILL.md contract that governed this step, and harness capabilities it engaged. */
  skill?: { id: string; version: string; contractDigest: string };
  engagements?: Array<{ capability: string; effect: string; version?: string }>;
  /** Spec 426 — WHICH EXECUTOR THIS STEP REACHED, when it called one: the executor's id and the intent it was
   *  asked for. A run that crossed into another agent's MCP server used to render as a tool id and a duration,
   *  with the server it reached nowhere in the record a person could read. */
  invoke?: { executor: string; intent: string; receipt?: Record<string, unknown> };
  /** Spec 438 §13 — what the step ASKED FOR and what CAME BACK, bounded. Present only on the asker's own
   *  inspector read: the durable provenance is content-free on purpose, and this is added at the view. */
  args?: Record<string, unknown>;
  output?: Record<string, unknown>;
}
export interface RunInspectorRecord {
  runRef: string; endedAt: string; agent: string; asker?: string; outcome: string; chainId?: number;
  playbook?: { skillId: string; version: string; commitment: string };
  inResponseTo?: { agent: string; runRef: string; stepRef?: string };
  steps: RunInspectorStep[];
  bill?: { vaultCalls: number; doRequests: number; byStep: Record<string, { vaultCalls: number; doRequests: number }> };
  canceled?: { at: number; by: string; afterSteps: number; note?: string };
  plannedSteps?: number;
  /** Spec 414 A1 — the trace from the door: how the intent arrived, the variant it ran under, the model calls it made,
   *  the starting state it ran from, and the harness capabilities engaged on the run as a whole. */
  door?: RunDoorView;
  variant?: VariantView;
  startingState?: { digest: string };
  modelCalls?: ModelCallView[];
  engagements?: EngagementView[];
  /** Spec 418 §3 — the turn's operations: ms per stage, the selection, the skill stage, the conversation. */
  operational?: RunOperationalView;
  /** Spec 438 §3 — the Endeavor this run was part of, when it named one. Absent is the honest value. */
  work?: { endeavorId: string; commitmentId?: string; planStepId?: string };
}
export async function fetchRunInspector(session: { token: string }, addressee: Address, runRef: string): Promise<RunInspectorRecord | { error: string }> {
  const out = (await postA2a('/a2a/harness/provenance', { session: session.token, addressee, runRef, format: 'record' })) as { ok?: boolean; error?: string; record?: RunInspectorRecord };
  return out.ok && out.record ? out.record : { error: out.error ?? 'the run could not be read back' };
}

/** Spec 438 §4 — HOW COMPLETE IS WHAT A RUN LEFT BEHIND: five separate readings plus cost, computed by the
 *  runtime from the FULL record (the listing drops the steps, so it cannot answer coverage honestly). */
export interface EvidenceStatusView {
  runRef: string;
  coverage: { state: 'complete' | 'incomplete' | 'unknown'; plannedSteps: number; recordedSteps: number; missing: string[]; skipped: string[]; replayed: string[] };
  consistency: { state: 'consistent' | 'conflicting' | 'unknown'; conflicts: string[] };
  origin: { state: 'executor-observed' | 'mixed'; delegatedSteps: string[] };
  integrity: { state: 'unchecked' | 'hash-validated' | 'signature-validated' | 'anchored'; anchorDigest?: string };
  assessment: { state: 'unassessed' | 'assessed'; count: number };
  cost: { state: 'reported' | 'partial' | 'unavailable'; tokensIn?: number; tokensOut?: number; modelCalls: number; callsMissingUsage: number };
  effectUncertain: boolean;
}
export async function fetchRunEvidence(session: { token: string }, addressee: Address, runRef: string): Promise<EvidenceStatusView | { error: string }> {
  const out = (await postA2a('/a2a/harness/evidence', { session: session.token, addressee, runRef })) as { ok?: boolean; error?: string; evidence?: EvidenceStatusView };
  return out.ok && out.evidence ? out.evidence : { error: out.error ?? 'the run\u2019s evidence could not be read' };
}

/** Spec 438 §4 — WHAT NEEDS A PERSON, over everything this agent did. Data, never advice: a finding says what
 *  was observed and what it means, and the decision stays with whoever holds the authority to act. */
export interface AttentionFindingView {
  kind: 'unreadable-record' | 'conflicting-sources' | 'tool-failure' | 'effect-uncertain' | 'export-missing' | 'mandate-not-presented' | 'commitment-past-deadline';
  severity: 'act' | 'review' | 'note';
  runRef?: string;
  detail: string;
  subjects?: string[];
}
export async function fetchAttention(session: { token: string }, addressee: Address): Promise<{ findings: AttentionFindingView[]; considered: number } | { error: string }> {
  const out = (await postA2a('/a2a/harness/evidence', { session: session.token, addressee })) as { ok?: boolean; error?: string; findings?: AttentionFindingView[]; considered?: number };
  return out.ok && out.findings ? { findings: out.findings, considered: out.considered ?? 0 } : { error: out.error ?? 'the attention feed could not be read' };
}

/** Spec 438 §13 — THE AGENT'S RECORD: the five stages joined. Counts and lists only; a surface may say
 *  "3 of 11" out loud but receives no ratio, because a number arrives already interpreted and a pair of
 *  counts does not. `assessmentsRead: false` means the vault could not be surveyed — which is a different
 *  fact from "nobody has judged these" and must never render as the same thing. */
export interface AgentRecordView {
  agent: string;
  endings: Record<'completed' | 'failed' | 'denied' | 'suspended' | 'authority-required' | 'canceled' | 'unknown', number>;
  total: number;
  firstEndedAt?: string;
  lastEndedAt?: string;
  evidence: { complete: number; incomplete: number; unknown: number; unreported: number; effectUncertain: number };
  assessment: {
    runsAssessed: number; runsUnassessed: number; current: number; stale: number; orphaned: number;
    undetermined: number; superseded: number; evaluators: string[]; criteria: string[];
    outcomes: Record<'passed' | 'failed' | 'cantTell' | 'inapplicable' | 'untested', number>;
  };
  work: { runsWithWork: number; endeavors: string[]; continuations: number };
}
export async function fetchAgentRecord(session: { token: string }, addressee: Address): Promise<{ record: AgentRecordView; words: string[]; read: number; assessmentsRead: boolean; unreadable?: string[] } | { error: string }> {
  const out = (await postA2a('/a2a/harness/record', { session: session.token, addressee })) as
    { ok?: boolean; error?: string; record?: AgentRecordView; words?: string[]; read?: number; assessmentsRead?: boolean; unreadable?: string[] };
  return out.ok && out.record
    ? { record: out.record, words: out.words ?? [], read: out.read ?? 0, assessmentsRead: out.assessmentsRead === true, ...(out.unreadable ? { unreadable: out.unreadable } : {}) }
    : { error: out.error ?? 'this agent\u2019s record could not be read' };
}

/** Spec 414 A2 — THE RUN'S MEASUREMENTS (W3C DQV, `run.measures:<runRef>`) from the acting agent's vault, as metric →
 *  value rows. Absent while the export has not landed — said, never guessed. */
export interface RunMeasureRow { metric: string; value: number; unit?: string; step?: string }
export async function fetchRunMeasures(session: { token: string }, addressee: Address, runRef: string): Promise<{ rows: RunMeasureRow[] } | { error: string }> {
  const out = (await postA2a('/a2a/harness/provenance', { session: session.token, addressee, runRef, format: 'measures' })) as { ok?: boolean; error?: string; measures?: { graph?: Array<Record<string, unknown>> } };
  if (!out.ok || !out.measures) return { error: out.error ?? 'no measurements yet' };
  const rows = (out.measures.graph ?? []).filter((n) => 'value' in n && 'isMeasurementOf' in n).map((n) => {
    const metric = String(n['isMeasurementOf']).split('#').pop()!.replace(/^m-/, '').replace(/([A-Z])/g, '-$1').toLowerCase();
    // A measurement is computedOn the run (`urn:ap:prov:act:<runRef>`) or one of its steps (`…:<runRef>:<stepRef>`).
    const on = String(n['computedOn'] ?? '');
    const prefix = `urn:ap:prov:act:${runRef}:`;
    const step = on.startsWith(prefix) ? on.slice(prefix.length) : undefined;
    // UCUM: `{count}` is an annotation (a dimensionless count) — no unit to print; `ms`, `By` … are units.
    const unit = n['unit'] ? String(n['unit']).split(/[#/]/).pop()!.replace(/^\{.*\}$/, '') : '';
    return { metric, value: Number(n['value']), ...(unit ? { unit } : {}), ...(step ? { step } : {}) };
  });
  return { rows };
}

export async function fetchSpans(session: { token: string }, addressee: Address, runRef: string): Promise<RunProvenance | { error: string }> {
  const out = (await postA2a('/a2a/harness/spans', { session: session.token, addressee, runRef })) as { ok?: boolean; error?: string } & Partial<RunProvenance>;
  return out.ok ? { spans: out.spans ?? [], retention: out.retention, ...(out.exporter ? { exporter: out.exporter } : {}), export: out.export ?? null } : { error: out.error ?? 'the run could not be read back' };
}

/** Spec 398 §5 / APUX-034 — the DRAFT RECIPE a completed run becomes: the runtime composes it from the record and the
 *  playbook (never from a key); saving it in the Library is the person's act, done here. */
export interface RecipeDraft { name: string; fileName: string; capabilities: string[]; roles: Array<{ role: string; from: string; firstBoundTo?: string }>; steps: Array<{ n: number; capability: string; args: Record<string, unknown>; risk?: string; action?: string }>; skillMd: string; notes: string[] }
export async function draftRecipeOf(session: { token: string }, addressee: Address, runRef: string): Promise<{ ok: true; recipe: RecipeDraft; playbookRead: boolean } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/recipe', { session: session.token, addressee, runRef })) as { ok?: boolean; error?: string; recipe?: RecipeDraft; playbookRead?: boolean };
  return out.ok && out.recipe ? { ok: true, recipe: out.recipe, playbookRead: out.playbookRead === true } : { ok: false, error: out.error ?? 'the run could not be drafted as a recipe' };
}

/** Spec 398 §5.3 — CANCEL an unfinished run: it stops; what already happened stands (steps 1–N and their receipts).
 *  One of four distinct controls — not a pause (a trigger's), not a revoke (a delegation's, under Security), not an
 *  undo (a new intent with its own mandate). Only whoever could resume the run may stop it. */
export async function cancelRun(session: { token: string }, addressee: Address, runRef: string, note?: string): Promise<{ ok: true; stoppedAfter: number; happened: string[] } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/cancel', { session: session.token, addressee, runRef, ...(note ? { note } : {}) })) as { ok?: boolean; error?: string; stoppedAfter?: number; happened?: string[] };
  return out.ok ? { ok: true, stoppedAfter: out.stoppedAfter ?? 0, happened: out.happened ?? [] } : { ok: false, error: out.error ?? 'the run could not be stopped' };
}

export async function fetchParkedRuns(session: { token: string }, addressee: Address): Promise<ParkedRun[]> {
  const out = (await postA2a('/a2a/harness/runs', { session: session.token, addressee })) as { ok?: boolean; runs?: ParkedRun[] };
  return out.ok ? out.runs ?? [] : [];
}

/** Spec 370 P5 / 375 — one row of the agent's schedule: what its playbook asks on its own, fired by what, and
 *  what the last firing reached. A webhook row carries its bearer token (admission, never authority). */
export interface TriggerRow {
  triggerId: string; kind?: 'schedule' | 'event' | 'webhook' | 'message' | 'connector' | 'once'; ask: string;
  every?: string; nextAt?: number; on?: { event?: string; profile?: string }; token?: string;
  lastAt?: number; lastRunRef?: string; lastOutcome?: 'answered' | 'parked' | 'failed'; lastSaid?: string;
  /** Spec 398 §5.3 — paused: nothing new starts; by a steward, or by the budget (§5.4). */
  paused?: { at: number; by: 'steward' | 'budget'; note?: string };
  /** Spec 398 §5.4 — vault calls per firing; exhaustion pauses. */
  /** `declared` — written on the SKILL.md trigger itself (398 §5.4); otherwise a steward set it on the row. */
  budget?: { vaultCalls: number; declared?: true };
  lastBill?: { vaultCalls: number; doRequests: number };
  /** Spec 402 W3 — a routine the person DECLARED from a sentence (hers, not the playbook's): who, when, her words, her zone. */
  declared?: { by: string; at: number; saidAs: string; when: string; tz: string; name?: string };
}

/** Spec 402 W3 — remove a routine the person declared (a playbook's routine goes with the playbook). */
export async function removeTrigger(session: { token: string }, addressee: Address, triggerId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/triggers/remove', { session: session.token, addressee, triggerId })) as { ok?: boolean; error?: string };
  return out.ok ? { ok: true } : { ok: false, error: out.error ?? 'the routine could not be removed' };
}

/** Spec 403 W2/W4 — the person's preferences: nudges by email and how her agent answers. GET without `set`. */
export interface PersonPreferencesView { notify?: { email?: boolean; routines?: boolean }; answer?: { style?: 'brief' | 'full'; language?: string; callMe?: string }; updatedAt?: string }
export type PreferencesChange = { notify?: { email?: boolean | null; routines?: boolean | null }; answer?: { style?: 'brief' | 'full' | null; language?: string | null; callMe?: string | null } };
export async function personPreferences(session: { token: string }, set?: PreferencesChange): Promise<{ ok: true; preferences: PersonPreferencesView; emailRail: boolean; email: string | null } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/preferences', { session: session.token, ...(set ? { set } : {}) })) as { ok?: boolean; error?: string; preferences?: PersonPreferencesView; emailRail?: boolean; email?: string | null };
  return out.ok ? { ok: true, preferences: out.preferences ?? {}, emailRail: !!out.emailRail, email: out.email ?? null } : { ok: false, error: out.error ?? 'the preferences could not be read' };
}

/** Spec 323 W6 — rebuild the person's DECLARED routine rows on her agent from the record in her vault (`routines.data`).
 *  What a new deployment does on her first ask; `force` re-compiles every clock. Self only. */
export async function rebuildRoutines(session: { token: string }, addressee: Address, force = false): Promise<{ ok: true; record: number; added: number; removed: number } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/triggers/rebuild', { session: session.token, addressee, force })) as { ok?: boolean; error?: string; record?: number; added?: number; removed?: number };
  return out.ok ? { ok: true, record: out.record ?? 0, added: out.added ?? 0, removed: out.removed ?? 0 } : { ok: false, error: out.error ?? 'the routines could not be rebuilt' };
}

/** Spec 398 §5.3 / §5.4 — pause or resume a routine, or set its budget (null clears). Stewards only. */
export async function pauseTrigger(session: { token: string }, addressee: Address, triggerId: string, change: { paused?: boolean; note?: string; budget?: { vaultCalls: number } | null }): Promise<{ ok: true; trigger: TriggerRow } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/triggers/pause', { session: session.token, addressee, triggerId, ...change })) as { ok?: boolean; error?: string; trigger?: TriggerRow };
  return out.ok && out.trigger ? { ok: true, trigger: out.trigger } : { ok: false, error: out.error ?? 'the routine could not be changed' };
}

/** What fires a row, in words — the source a steward reads beside the ask. Pure; display only. */
export function triggerSourceLabel(row: TriggerRow, hookUrl?: string): string {
  switch (row.kind ?? 'schedule') {
    case 'event': return `when ${row.on?.event ?? 'an Endeavor event'} is committed on this agent's log`;
    case 'message': return `when a ${row.on?.profile === 'dm' ? 'direct message' : row.on?.profile ?? 'message'} is admitted into this agent's inbox`;
    case 'webhook': return hookUrl ? `when ${hookUrl} is called with this row's token` : 'when its hook is called with this row\'s token';
    default: return row.every ? `every ${row.every.replace(/^P(T)?/, '').toLowerCase().replace('24h', 'day').replace('7d', 'week').replace(/(\d+)h$/, '$1 hours').replace(/(\d+)d$/, '$1 days')}` : 'on a schedule';
  }
}

/** The agent's schedule (stewards only): the rows its playbook declares. */
export async function listTriggers(session: { token: string }, addressee: Address): Promise<TriggerRow[]> {
  const out = (await postA2a('/a2a/harness/triggers', { session: session.token, addressee })) as { ok?: boolean; triggers?: TriggerRow[]; error?: string };
  if (!out.ok) throw new Error(out.error ?? 'the schedule could not be read');
  return out.triggers ?? [];
}

/** Run one trigger now, as its source would. Returns what the firing reached. */
export async function fireTrigger(session: { token: string }, addressee: Address, triggerId: string): Promise<{ outcome: string; said?: string; runRef: string }> {
  const out = (await postA2a('/a2a/harness/triggers/fire', { session: session.token, addressee, triggerId })) as { ok?: boolean; outcome?: string; said?: string; runRef?: string; error?: string };
  if (!out.ok) throw new Error(out.error ?? 'the trigger did not fire');
  return { outcome: out.outcome ?? 'unknown', ...(out.said ? { said: out.said } : {}), runRef: out.runRef ?? '' };
}

/** Spec 375 W3 — mint a webhook row a new token; the old one stops opening the door. */
export async function rotateTrigger(session: { token: string }, addressee: Address, triggerId: string): Promise<TriggerRow> {
  const out = (await postA2a('/a2a/harness/triggers/rotate', { session: session.token, addressee, triggerId })) as { ok?: boolean; trigger?: TriggerRow; error?: string };
  if (!out.ok || !out.trigger) throw new Error(out.error ?? 'the token was not rotated');
  return out.trigger;
}

/** Spec 370 P2 — one sentence the agent said about its own progress, as the run went. */
export interface ProgressLine { seq: number; at: number; type: string; stepRef?: string; toolId?: string; said: string; terminal?: boolean; /** Spec 418 A1 — a streamed answer so far (`AnswerDraft`); the latest replaces the earlier. */ draft?: string }

/** The run's progress lines after `after`, held by the agent for up to ~3 s until there is something new
 *  (a long poll). `known:false` = nothing recorded yet for this runRef. */
export async function fetchProgress(session: { token: string }, addressee: Address, runRef: string, after: number): Promise<{ lines: ProgressLine[]; terminal: boolean; known: boolean }> {
  const res = await postA2a('/a2a/harness/progress', { session: session.token, addressee: addressee.toLowerCase(), runRef, after, wait: 3_000 }) as { ok?: boolean; lines?: ProgressLine[]; terminal?: boolean; known?: boolean };
  if (!res.ok) return { lines: [], terminal: false, known: false };
  return { lines: res.lines ?? [], terminal: !!res.terminal, known: res.known !== false };
}

/** Ask once. The first turn carries only the sentence; later turns carry what the agent asked for. */
export async function ask(session: { token: string }, state: AskTurnState): Promise<{ reply: AskReply; resumable: boolean; waiting?: string; unfinishedRuns?: UnfinishedRun[]; unfinishedTotal?: number }> {
  // What is NEW goes up; what the agent already holds does not. Once a run is checkpointed the question
  // and the earlier answers are its own, so this turn carries the runRef and whatever the person just did.
  //
  // A mandate is the exception, and it has to be: the turn that GRANTS one is a turn on a run that is
  // already resumable, so "the agent is holding this run" cannot mean "it has this". Dropping it here
  // sent the run back to asking for authority it had just been given, forever.
  const res = await post({
    session: session.token,
    addressee: state.addressee,
    runRef: state.runRef,
    ...(state.surface ? { surface: state.surface } : {}),
    ...(state.resumable ? {} : { message: state.message }),
    // A plan travels on the first turn AND on a resume that edits the draft (spec 361 I5): the agent
    // re-plans from the edited version and re-verifies from scratch.
    ...(state.plan ? { plan: state.plan } : {}),
    ...(state.plan && state.rowsOnly ? { rowsOnly: true } : {}),
    ...(state.presented ? { presented: state.presented } : {}),
    ...(state.channel ? { channel: state.channel } : {}),
    ...(state.model ? { model: state.model } : {}),
    supplied: state.supplied,
  });
  if (!res.ok || !res.reply) {
    return {
      reply: { kind: 'refused', runRef: state.runRef, outcome: 'failed', error: res.detail ?? res.error ?? 'the agent could not be reached', receipts: [] },
      resumable: false,
    };
  }
  return { reply: res.reply, resumable: !!res.resumable, ...(res.waiting ? { waiting: res.waiting } : {}), ...(res.unfinishedRuns?.length ? { unfinishedRuns: res.unfinishedRuns } : {}), ...(res.unfinishedTotal ? { unfinishedTotal: res.unfinishedTotal } : {}) };
}

const PAYMENT_TYPE = 'urn:ap:rar:treasury.payment.execute';

const CUSTODY_ABI = [
  { type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'hasPasskey', stateMutability: 'view', inputs: [{ name: 'credentialIdDigest', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;

/**
 * CAN this credential grant authority as `delegator`? Asked BEFORE the person is put through a signing
 * ceremony, because the answer is knowable and the alternative is cruel: they sign, the verifier reads the
 * signature against an SA their key does not custody, and the run comes back "not-live: delegation
 * signature did not verify" — true, unhelpful, and after the fact.
 *
 * An agent can appear in your home's tree without your credential custodying it — a workspace someone else
 * stewards, seeded or handed over. Being in the tree is not custody, and only custody can grant.
 */
export async function canGrantAs(delegator: Address, credential: AskCredential): Promise<boolean> {
  const pub = createPublicClient({ chain: CHAIN, transport: http('/a2a/rpc') });
  const code = await pub.getBytecode({ address: delegator }).catch(() => undefined);
  if (!code || code === '0x') return false; // an undeployed agent custodies nothing — fail closed
  return credential.kind === 'eoa'
    ? (await pub.readContract({ address: delegator, abi: CUSTODY_ABI, functionName: 'isCustodian', args: [credential.address] }).catch(() => false)) === true
    : (await pub.readContract({ address: delegator, abi: CUSTODY_ABI, functionName: 'hasPasskey', args: [credential.credentialIdDigest] }).catch(() => false)) === true;
}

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
  return /^0x[0-9a-fA-F]{64}$/.test(String(requirement.planDigest ?? ''));
}

export function assertPlanBound(requirement: MandateRequirementV1, digestBinding: string): void {
  if (/^0x0{40}$/i.test(digestBinding)) throw new Error('This deployment cannot grant a mandate: the enforcer that binds authority to one request is not deployed here.');
  // No exception: a step the agent hands to a specialist is plan-bound too — the specialist presents the member form.
  if (/^0x[0-9a-fA-F]{64}$/.test(String(requirement.planDigest ?? ''))) return;
  throw new Error('the agent asked for a mandate not bound to a checked plan — nothing was signed');
}

const EXECUTE_BATCH = parseAbi(['function executeBatch((address target, uint256 value, bytes data)[] calls)']);
const PACKED_USER_OP = {
  PackedUserOperation: [
    { type: 'address', name: 'sender' }, { type: 'uint256', name: 'nonce' }, { type: 'bytes', name: 'initCode' },
    { type: 'bytes', name: 'callData' }, { type: 'bytes32', name: 'accountGasLimits' }, { type: 'uint256', name: 'preVerificationGas' },
    { type: 'bytes32', name: 'gasFees' }, { type: 'bytes', name: 'paymasterAndData' },
  ],
} as const;
const PAYMASTER_SIG_MAGIC = '22e325a297439656';

/**
 * THE BATCH SIGNED IS THE BATCH SHOWN (audit 2026-12-02 P6-2 review). Before the one prompt, the Home decodes the operation
 * the runtime built and checks it is EXACTLY the approvals the card displayed: sent from the delegator, deploying nothing,
 * whose call is `executeBatch` of one approve call per displayed digest, in order, value 0, built the way this deployment's
 * generation approves (`buildApproveHashCall`); and that the hash it asks the credential to sign is that operation's own
 * EntryPoint hash (v0.9 EIP-712, domain ERC4337/1 at this chain's EntryPoint), recomputed here. Anything else is refused
 * and nothing is signed. A paymaster signature in the v0.9 suffix form is refused rather than hashed by a second rule.
 */
export function checkApprovalBatch(
  built: { userOp?: Record<string, string>; userOpHash?: string },
  expected: { delegator: Address; digests: readonly Hex[]; generation: number; epoch?: bigint },
): Hex {
  const op = built.userOp ?? {};
  const refuse = (why: string): never => { throw new Error(`the approval the agent built is not the one shown (${why}) — nothing was signed`); };
  if (String(op.sender ?? '').toLowerCase() !== expected.delegator.toLowerCase()) refuse('another sender');
  if ((op.initCode ?? '0x') !== '0x') refuse('it deploys an account');
  let calls: readonly { target: string; value: bigint; data: string }[];
  try {
    const d = decodeFunctionData({ abi: EXECUTE_BATCH, data: op.callData as Hex });
    calls = d.args[0];
  } catch { return refuse('not an approval batch'); }
  const g = expected.generation;
  const scheme = g === 1 ? { generation: 1 as const } : g === 2 ? { generation: 2 as const, epoch: expected.epoch ?? refuse('no custody epoch read') } : { generation: g as 3 | 4, account: expected.delegator };
  const want = expected.digests.map((d) => buildApproveHashCall(CONTRACTS.approvedHashRegistry as Address, d, scheme as never));
  if (calls.length !== want.length) refuse(`${calls.length} calls for ${want.length} approvals`);
  calls.forEach((c, i) => {
    if (c.target.toLowerCase() !== want[i]!.to.toLowerCase() || c.value !== 0n || c.data.toLowerCase() !== want[i]!.data.toLowerCase()) refuse(`call ${i + 1} is not approval ${i + 1}`);
  });
  const pmd = String(op.paymasterAndData ?? '0x').toLowerCase();
  if (pmd.endsWith(PAYMASTER_SIG_MAGIC)) refuse('an unrecognised paymaster signature form');
  let hash: Hex;
  try {
    hash = hashTypedData({
      domain: { name: 'ERC4337', version: '1', chainId: CHAIN_ID, verifyingContract: CONTRACTS.entryPoint as Address },
      types: PACKED_USER_OP, primaryType: 'PackedUserOperation',
      message: {
        sender: op.sender as Address, nonce: BigInt(op.nonce!), initCode: '0x', callData: op.callData as Hex,
        accountGasLimits: op.accountGasLimits as Hex, preVerificationGas: BigInt(op.preVerificationGas!), gasFees: op.gasFees as Hex,
        paymasterAndData: (op.paymasterAndData ?? '0x') as Hex,
      },
    });
  } catch { return refuse('a malformed operation'); }
  if (String(built.userOpHash ?? '').toLowerCase() !== hash.toLowerCase()) refuse('the hash to sign is not this operation\'s');
  return hash;
}

/** The digests a one-prompt batch co-approves besides the mandate, each with the words the card shows for it.
 *  A sibling with no words, or a digest that is not 32 bytes, cannot be shown and is refused (audit 2026-12-02 P6-2). */
export function alsoApprovedLines(reply: Extract<AskReply, { kind: 'authority_required' }>): Array<{ purpose: string; digest: Hex }> {
  return (reply.alsoApprove ?? []).map((a) => {
    const purpose = typeof a?.purpose === 'string' ? a.purpose.trim() : '';
    if (!purpose || !/^0x[0-9a-fA-F]{64}$/.test(String(a?.digest ?? ''))) throw new Error('the agent asked to approve something it did not describe — nothing was signed');
    return { purpose, digest: a.digest as Hex };
  });
}

/** WHAT A SPOKEN "APPROVE" APPROVES (audit 2026-12-02 P6-2 review): the mandate and each sibling the agent asked to
 *  approve with it — the lines the card renders, which the voice also SAYS (`words`) before it listens. `digests` is
 *  handed to `mintApprovedMandate` as what was shown, so a batch with siblings goes through by voice exactly as by the
 *  button. Unreadable siblings yield none, and the mint then refuses the batch. */
export function voiceApproval(reply: Extract<AskReply, { kind: 'authority_required' }>): { digests: Hex[]; words: string } {
  try {
    const also = alsoApprovedLines(reply);
    const step = stepApprovalOf(reply) ? [stepApprovalWords(capabilityWords(reply.capability))] : [];
    const said = [...also.map((a) => a.purpose), ...step];
    return { digests: also.map((a) => a.digest), words: said.length ? `The same signature also approves: ${said.join('; ')}.` : '' };
  } catch { return { digests: [], words: '' }; }
}

/**
 * Mint the mandate the agent said it would need, and sign it as the DELEGATOR.
 *
 * The caveats are built HERE from the requirement — not accepted from the server — so what the person's
 * credential signs is what this surface computed from what it showed them. The enforcers are the deployed
 * ones this build targets; a deployment with no `DigestBindingEnforcer` cannot bind a mandate to one ask,
 * and we refuse rather than mint a broader authority than the person was shown (ADR-0013: no fallback).
 */
/**
 * THE ONE-PROMPT CEREMONY — spec 361 I4. When an act needs the same delegator's signature on MORE than
 * the mandate (an invitation also needs the org→invitee grant), signing each digest is a prompt per
 * digest. Instead: build the mandate UNSIGNED with the 0x03 approved-hash sentinel, then approveHash
 * its digest AND every `alsoApprove` digest in ONE org userOp — one custodian signature over one
 * userOpHash authorizes everything the act needs. Each wire verifies on chain through the SA's
 * ERC-1271 approved-hash branch (the spec-253 mechanism); nothing here weakens a gate, it batches the
 * consent the gates already require.
 */
export async function mintApprovedMandate(
  reply: Extract<AskReply, { kind: 'authority_required' }>,
  signHash: SignHash,
  session: { token: string },
  /** The co-approved digests the card SHOWED the person (`alsoApprovedLines`, rendered). Any the reply carries that
   *  are not here are refused before anything is signed (audit 2026-12-02 P6-2). */
  shown: readonly Hex[],
): Promise<MintedMandate> {
  const enforcers = {
    delegationManager: CONTRACTS.delegationManager, timestamp: CONTRACTS.timestampEnforcer,
    allowedTargets: CONTRACTS.allowedTargetsEnforcer, allowedMethods: CONTRACTS.allowedMethodsEnforcer,
    value: CONTRACTS.valueEnforcer, payment: CONTRACTS.paymentEnforcer, digestBinding: CONTRACTS.digestBindingEnforcer,
    // Spec 410 §7 — the payload-classes caveat, on an estate that deployed its enforcer (generation 3). A requirement
    // that names payload classes on an estate without it cannot be minted honestly, and the handler says so.
    ...(/^0x0{40}$/i.test(CONTRACTS.payloadClassesEnforcer) ? {} : { payloadClasses: CONTRACTS.payloadClassesEnforcer }),
  };
  assertPlanBound(reply.requirement, CONTRACTS.digestBindingEnforcer);
  const also = alsoApprovedLines(reply);
  const seen = new Set(shown.map((d) => d.toLowerCase()));
  const unshown = also.filter((a) => !seen.has(a.digest.toLowerCase()));
  if (unshown.length) throw new Error(`the agent asked to approve ${unshown.length} more thing(s) than this card showed — nothing was signed`);
  const caveats = mandateCaveats(reply.requirement, enforcers as never);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let salt = 0n;
  for (const b of bytes) salt = (salt << 8n) | BigInt(b);
  const mandate: Delegation = { delegator: reply.delegator, delegate: reply.delegate, authority: ROOT_AUTHORITY, caveats, salt, signature: '0x' };
  const mandateDigest = hashDelegation(mandate, CHAIN_ID, CONTRACTS.delegationManager);
  // H12 point 7 (spec 448 §0, harness `approvalsToSignWithMandate`) — HER APPROVAL OF THE STEP, under THIS mandate, in the
  // same operation: computed here from the offer and the mandate digest this surface computed, never accepted as a digest.
  const step = stepApprovalOf(reply);
  const stepDigests = step ? await stepApprovalDigests(step, mandateDigest, reply.requirement.planDigest as string) : [];
  const digests = [mandateDigest, ...also.map((a) => a.digest), ...stepDigests];

  const j = async (r: Response) => (await r.json().catch(() => ({}))) as Record<string, unknown>;
  await ensureCsrfToken();
  const H = { 'content-type': 'application/json', ...csrfHeaders() };
  // A batch built while this account's previous operation is still landing (a sign-in's own grant, a moment ago) is
  // refused on chain; built again a few seconds later, it goes through. Twice more at most, then the refusal stands.
  for (let attempt = 0; ; attempt++) {
    const a = (await j(await fetch('/a2a/harness/authorize', { method: 'POST', credentials: 'include', headers: H, body: JSON.stringify({ session: session.token, delegator: reply.delegator, digests }) }))) as { ok?: boolean; userOpHash?: `0x${string}`; userOp?: Record<string, string>; error?: string };
    if (a.ok !== true || !a.userOpHash) throw new Error(String(a.error ?? 'the approval batch could not be built'));
    // The operation is decoded and held to what was shown before the credential sees its hash (audit P6-2 review).
    const epoch = CONTRACTS_GENERATION === 2 ? await readCustodyEpoch(createPublicClient({ chain: CHAIN, transport: http('/a2a/rpc') }), reply.delegator) : undefined;
    const opHash = checkApprovalBatch(a, { delegator: reply.delegator, digests, generation: CONTRACTS_GENERATION, ...(epoch !== undefined ? { epoch } : {}) });
    // THE prompt. One signature, every authority this act needs.
    const signature = await signHash(opHash);
    const b = await j(await fetch('/a2a/harness/authorize', { method: 'POST', credentials: 'include', headers: H, body: JSON.stringify({ session: session.token, delegator: reply.delegator, userOp: a.userOp, signature }) }));
    if (b.ok === true) break;
    if (attempt >= 2) throw new Error(String(b.error ?? 'the approval batch was not accepted on chain'));
    await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
  }
  mandate.signature = '0x03';
  // The approvals ride back on the resume as answers into THAT step: her account answers ERC-1271 for each approved hash
  // (the `0x03` approved-hash form), and the runtime's port judges each against the binding the loop computes.
  const supplied: SuppliedInput[] = step ? stepDigests.map((digest) => ({ stepRef: step.stepRef, signature: { digest, signer: step.approver.toLowerCase(), signature: '0x03' } })) : [];
  return { wire: toWire(mandate), supplied };
}

/** A minted mandate and, when her approval of the step was approved with it, the answers that carry it on the resume. */
export interface MintedMandate { wire: DelegationWire; supplied: SuppliedInput[] }

export async function mintMandate(
  reply: Extract<AskReply, { kind: 'authority_required' }>,
  signHash: SignHash,
): Promise<DelegationWire> {
  const enforcers = {
    delegationManager: CONTRACTS.delegationManager,
    timestamp: CONTRACTS.timestampEnforcer,
    allowedTargets: CONTRACTS.allowedTargetsEnforcer,
    allowedMethods: CONTRACTS.allowedMethodsEnforcer,
    value: CONTRACTS.valueEnforcer,
    payment: CONTRACTS.paymentEnforcer,
    digestBinding: CONTRACTS.digestBindingEnforcer,
  };
  assertPlanBound(reply.requirement, enforcers.digestBinding);
  const caveats = mandateCaveats(reply.requirement, enforcers as never);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let salt = 0n;
  for (const b of bytes) salt = (salt << 8n) | BigInt(b);
  const mandate: Delegation = {
    delegator: reply.delegator, delegate: reply.delegate,
    authority: ROOT_AUTHORITY, caveats, salt, signature: '0x',
  };
  mandate.signature = await signHash(hashDelegation(mandate, CHAIN_ID, CONTRACTS.delegationManager));
  return toWire(mandate);
}

/** What the person is told they are granting. Deliberately plain: a capability, a parent, this request,
 *  and how long — the four things that make a mandate narrower than a login. */
export function describeRequirement(reply: Extract<AskReply, { kind: 'authority_required' }>): {
  capability: string; delegator: Address; expiresInMinutes: number;
} {
  const now = Math.floor(Date.now() / 1000);
  return {
    capability: reply.capability,
    delegator: reply.delegator,
    expiresInMinutes: Math.max(1, Math.round(((reply.requirement.validUntil ?? now) - now) / 60)),
  };
}

/** Human words for the capabilities an Ask can need. Unknown ids fall back to the id itself — an
 *  unfamiliar capability must still be readable, never silently blank. */
/**
 * Plain words for a capability, from the AGENT's published vocabulary.
 *
 * This used to be a hand-kept map here, and it was missing three of the seven — so the card that asks a
 * person to authorize a message said "needs permission to messaging.direct.send", which is an identifier,
 * not a sentence. A surface that keeps its own copy of the agent's vocabulary keeps one that goes stale;
 * the words travel with the capability now, and this only reads them.
 *
 * Falls back to the id when the vocabulary has not been read yet — an unfamiliar capability must still
 * render, and an id is honest where an invented phrase would not be.
 */
export function capabilityWords(id: string): string {
  // A capability's plain words are the same whichever agent published it, so any cached vocabulary
  // answers. Search across the per-agent memo.
  for (const { caps } of vocabularyMemo.values()) {
    const hit = caps.find((c) => c.id === id);
    if (hit) return hit.label ?? id;
  }
  return id;
}

// ── Build (spec 398 §9 / ap-build B3) — the workspace's build runs, read through the same boundary a sentence would ──
export interface BuildRunRow { runId: string; record: string; repository: string; base: string; task: string; summary: string; files: string[]; evidence: { command: string; exitCode: number }; model: string; builtAt: string; runRef: string; workItem?: string }
/** The build runs a workspace left (a supplied plan — `build.run.list` at the organization; the reply's structured result). */
export async function listBuildRuns(session: { token: string }, workspace: Address): Promise<{ ok: true; runs: BuildRunRow[] } | { ok: false; error: string }> {
  try {
    const out = await ask(session, { message: 'what has been built', addressee: workspace, runRef: `build-list-${Date.now().toString(36)}`, presented: null, supplied: [], rowsOnly: true, plan: { steps: [{ toolId: 'build.run.list', args: { workspace } }] } });
    const r = out.reply;
    if (r.kind !== 'answer') return { ok: false, error: r.kind === 'authority_required' ? 'reading the build runs asked for authority — a read never should' : `the agent answered ${r.kind}` };
    const result = (r.results ?? []).find((x) => x.toolId === 'build.run.list')?.result as { runs?: BuildRunRow[]; refused?: string } | undefined;
    if (!result) return { ok: false, error: 'the agent answered without the runs (build.run.list is not on its playbook)' };
    if (result.refused) return { ok: false, error: result.refused };
    return { ok: true, runs: result.runs ?? [] };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

// ── The Build picker's lists (spec 398 §9): what the workspace's forge connector can write to, and a repository's branches ──
export interface RepositoryRow { repo: string; defaultBranch: string; private: boolean; url: string; pushedAt: string | null; description: string | null }
/** ONE supplied-plan read at the workspace; the structured result of the named tool, or why not. */
async function readAt<T>(session: { token: string }, workspace: Address, toolId: string, args: Record<string, unknown>, words: string): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  try {
    const out = await ask(session, { message: words, addressee: workspace, runRef: `read-${toolId}-${Date.now().toString(36)}`, presented: null, supplied: [], rowsOnly: true, plan: { steps: [{ toolId, args }] } });
    const r = out.reply;
    if (r.kind !== 'answer') return { ok: false, error: r.kind === 'authority_required' ? `${toolId} asked for authority — a read never should` : `the agent answered ${r.kind}` };
    const result = (r.results ?? []).find((x) => x.toolId === toolId)?.result as (T & { refused?: string }) | undefined;
    if (!result) return { ok: false, error: `the agent answered without a result (${toolId} is not on its playbook)` };
    if (result.refused) return { ok: false, error: result.refused };
    return { ok: true, result };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}
/** The repositories the workspace's GitHub connector can WRITE to — the only ones a submission could land on. */
export async function listRepositories(session: { token: string }, workspace: Address, q?: string): Promise<{ ok: true; repositories: RepositoryRow[]; total: number; truncated: boolean } | { ok: false; error: string }> {
  const r = await readAt<{ repositories: RepositoryRow[]; total: number; truncated: boolean }>(session, workspace, 'github.repos.list', { holder: workspace, ...(q ? { q } : {}), max: 200 }, 'which repositories can we build in');
  return r.ok ? { ok: true, repositories: r.result.repositories ?? [], total: r.result.total ?? 0, truncated: !!r.result.truncated } : r;
}
/** One repository's branches (default first), through the same connector. */
export async function listBranches(session: { token: string }, workspace: Address, repo: string): Promise<{ ok: true; defaultBranch: string; branches: string[] } | { ok: false; error: string }> {
  const r = await readAt<{ defaultBranch: string; branches?: string[] }>(session, workspace, 'github.repo.read', { holder: workspace, repo }, `what branches does ${repo} have`);
  return r.ok ? { ok: true, defaultBranch: r.result.defaultBranch, branches: r.result.branches ?? [r.result.defaultBranch] } : r;
}

// ── External MCP servers as connectors (spec 404) — attached at the runtime, the credential kept there, never here ──
export interface McpConnectorToolView { name: string; description: string; kind: 'read' | 'act'; why: 'annotation' | 'declared' | 'default'; capability: string }
export interface McpConnectorView { id: string; name: string; url: string; attachedAt: string; hasToken: boolean; server: { name: string | null; version: string | null; protocolVersion: string | null; instructions: string | null }; tools: McpConnectorToolView[] }
export async function mcpConnectors(session: { token: string }, op: 'list', holder?: Address): Promise<{ ok: true; connectors: McpConnectorView[] } | { ok: false; error: string }>;
export async function mcpConnectors(session: { token: string }, op: 'attach', holder: Address | undefined, input: { name: string; url: string; token?: string; reads?: string[] }): Promise<{ ok: true; connector: McpConnectorView } | { ok: false; error: string }>;
export async function mcpConnectors(session: { token: string }, op: 'remove', holder: Address | undefined, input: { id: string }): Promise<{ ok: true } | { ok: false; error: string }>;
export async function mcpConnectors(session: { token: string }, op: 'list' | 'attach' | 'remove', holder?: Address, input?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = (await postA2a('/a2a/harness/connectors/mcp', { session: session.token, op, ...(holder ? { holder } : {}), ...(input ?? {}) })) as { ok?: boolean; error?: string } & Record<string, unknown>;
  return out.ok ? { ok: true, ...out } : { ok: false, error: out.error ?? 'the runtime did not answer' };
}

// ── The agent's budget (P1.4) — declared by its steward, counted by the day at the runtime ──
export interface AgentBudgetView { type: 'ap.agent-budget.v1'; asksPerDay: number | null; vaultCallsPerDay: number | null; note?: string; setBy?: string; setAt?: string }
export interface BudgetDay { day: string; asks: number; vaultCalls: number; doRequests: number }
export async function agentBudget(session: { token: string }, agent: Address, set?: { asksPerDay?: number | null; vaultCallsPerDay?: number | null; note?: string }, days = 7): Promise<{ ok: true; budget: AgentBudgetView; days: BudgetDay[] } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/budget', { session: session.token, addressee: agent, days, ...(set ? { set } : {}) })) as { ok?: boolean; error?: string; budget?: AgentBudgetView; days?: BudgetDay[] };
  return out.ok && out.budget ? { ok: true, budget: out.budget, days: out.days ?? [] } : { ok: false, error: out.error ?? 'the runtime did not answer' };
}

// ── The operator view (spec 406 W1) — a projection over the run records; every row names a run whose evidence is elsewhere ──
export interface OpsSummaryView {
  window: { since: number; until: number }; agents: string[];
  totals: { runs: number; answered: number; parked: number; prompted: number; refused: number; errored: number; canceled: number; routed: number; vaultCalls: number; doRequests: number; steps: number; receipts: number; p50Ms: number | null; p95Ms: number | null };
  byDay: Array<{ day: string; runs: number; answered: number; parked: number; errored: number; vaultCalls: number }>;
  byCapability: Array<{ capability: string; runs: number; answered: number; parked: number; errored: number; p50Ms: number | null }>;
  byProvider: Array<{ provider: string; runs: number; p50Ms: number | null; p95Ms: number | null }>;
  byAgent: Array<{ agent: string; runs: number; answered: number; parked: number; errored: number; vaultCalls: number }>;
  byFailure: Array<{ failureClass: string; runs: number; sample: string | null }>;
  recent: Array<{ run_ref: string; at: number; agent: string; kind: string; capability: string | null; provider: string | null; duration_ms: number | null; vault_calls: number; failure_class: string | null }>;
  /** Spec 418 §3 — absent from a runtime that predates them (said, never zero-filled). */
  byStage?: Array<{ stage: string; runs: number; p50Ms: number | null; p95Ms: number | null }>;
  selection?: { recorded: number; held: number; holdRate: number | null; p50Ms: number | null; byApproach: Array<{ approach: string; runs: number; share: number; held: number; chose: number }>; byHold: Array<{ hold: string; runs: number }> };
  conversations?: { conversations: number; turns: number; turnsPerConversationP50: number | null; msPerTurnP50: number | null; tokensPerTurnP50: number | null;
    rows: Array<{ conversation: string; turns: number; firstAt: number; lastAt: number; totalMs: number | null; msPerTurnP50: number | null; tokens: number | null; tokensPerTurn: number | null }> };
}
export async function operatorView(session: { token: string }, input: { scope: 'agent' | 'estate' | 'organization'; addressee?: Address; window?: '24h' | '7d' | '30d' }): Promise<{ ok: true; summary: OpsSummaryView | null } | { ok: false; error: string }> {
  const out = (await postA2a('/a2a/harness/ops', { session: session.token, ...input })) as { ok?: boolean; error?: string; summary?: OpsSummaryView | null };
  return out.ok ? { ok: true, summary: out.summary ?? null } : { ok: false, error: out.error ?? 'the runtime did not answer' };
}
/** Rebuild the operator index from the records — eight agents per call; walks until the runtime says there is no next. */
export async function rebuildOperatorIndex(session: { token: string }, scope: { scope: 'agent' | 'estate' | 'organization'; addressee?: Address }, onProgress?: (done: number, total: number) => void): Promise<{ ok: true; agents: number; indexed: number } | { ok: false; error: string }> {
  let offset: number | null = 0; let agents = 0; let indexed = 0;
  while (offset !== null) {
    const out = (await postA2a('/a2a/harness/ops', { session: session.token, ...scope, rebuild: true, offset })) as { ok?: boolean; error?: string; rebuilt?: Array<{ agent: string; records: number; indexed: number }>; next?: number | null; total?: number };
    if (!out.ok) return { ok: false, error: out.error ?? 'the runtime did not answer' };
    agents += out.rebuilt?.length ?? 0; indexed += (out.rebuilt ?? []).reduce((a, r) => a + r.indexed, 0);
    onProgress?.(agents, out.total ?? agents);
    offset = out.next ?? null;
  }
  return { ok: true, agents, indexed };
}
