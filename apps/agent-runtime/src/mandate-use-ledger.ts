// THE DURABLE MANDATE-USE LEDGER — spec 445 / AUTH-5 (the single-use half of R917-P-3), owner decision 2.
// On chain a step's redemption is consumed under (delegator, delegationHash, kind, stepNonce). A step that never redeems
// (a message, a record, a credential issuance) had no such record: the same mandate + intent + plan verified again in a
// new run until `validUntil`. `delegationMandateVerifier` now REQUIRES this port, and a per-isolate map is not one.
//
// WHERE IT LIVES: Durable Object storage — the claim is one atomic read-then-write inside ONE object (the DO's input
// gate serialises storage operations), it survives a restart, and every isolate that verifies reaches the same object.
// WHICH OBJECT: the `A2aTaskDO` of the mandate's ROOT delegator (the principal whose authority it is). One agent, one
// writer; a mandate is the principal's, so every verifier of it — whatever the run, addressee or isolate — lands on the
// same table. (ADR-0055: this is a serving-plane counter. If it were wiped the cost is a mandate that could be used once
// more before `validUntil`, not a lost record — which is exactly why it is durable rather than in-memory.)
// FAILS CLOSED: no binding, no answer, a non-200 or a malformed answer is a throw — a refusal (`single-use-unrecorded`).
import type { Address, Hex } from 'viem';
import type { MandateAttemptV1, MandateBeginV1, MandateUseLedger } from '@agenticprimitives/delegation';
import { internalHeaders } from './internal-marker.js';

/** The internal routes on `A2aTaskDO` the ledger calls. `claim` answers "may this run use the mandate for this step?";
 *  `begin` / `complete` / `release` are the slot of one signed step (spec 448 rule 4: performed at most once). */
export const MANDATE_USE_CLAIM_PATH = '/internal/mandate-use/claim';
export const MANDATE_USE_BEGIN_PATH = '/internal/mandate-use/begin';
export const MANDATE_USE_COMPLETE_PATH = '/internal/mandate-use/complete';
export const MANDATE_USE_RELEASE_PATH = '/internal/mandate-use/release';
export const MANDATE_USE_SLOT_PATHS: ReadonlySet<string> = new Set([MANDATE_USE_BEGIN_PATH, MANDATE_USE_COMPLETE_PATH, MANDATE_USE_RELEASE_PATH]);

export type MandateUseEnv = Parameters<typeof internalHeaders>[0] & {
  A2A_TASKS?: DurableObjectNamespace;
};

/** Storage key for one use. Pure; the DO and the tests share it. */
export const mandateUseKey = (mandateRef: string, stepNonce: string): string =>
  `mandate-use:${mandateRef.toLowerCase()}:${stepNonce.toLowerCase()}`;

/** Storage key for the SLOT of one signed step (mandate reference × step nonce). */
export const mandateSlotKey = (mandateRef: string, stepNonce: string): string =>
  `mandate-slot:${mandateRef.toLowerCase()}:${stepNonce.toLowerCase()}`;

/** The atomic claim, over a DO storage. true ⇒ `holder` is first, or already holds it; false ⇒ another holder does. */
export async function claimMandateUse(
  storage: Pick<DurableObjectStorage, 'get' | 'put'>,
  use: { mandateRef: string; stepNonce: string; holder: string },
): Promise<boolean> {
  const key = mandateUseKey(use.mandateRef, use.stepNonce);
  const held = (await storage.get(key)) as string | undefined;
  if (held === undefined) { await storage.put(key, use.holder); return true; }
  return held === use.holder;
}

/** What the slot stores: the attempt that holds the step, the key it gave the downstream, and whether it was handed
 *  over (`retried`) or its effect recorded (`done`). There is no timer: a held attempt is never taken over by age. */
export interface MandateSlotRowV1 {
  holder: string; attempt: string; at: number; done: boolean; retried: boolean; operationId?: string;
  /** Spec 448 rule 4 (I5; REVIEW M-3) — the step was HANDED OVER from the parent's attempt to a specialist's: the parent's
   *  holder and attempt, restored if the specialist performs nothing. A slot is handed over at most once. */
  from?: { holder: string; attempt: string };
}

type SlotStorage = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;
type AttemptIn = MandateAttemptV1;

/**
 * THE SLOT (spec 448 rule 4; orchestration `slotTransition`, the contract `createMemoryMandateUseLedger` implements).
 * Each operation is ONE read-then-write inside the task object, which the Durable Object's input gate serialises, so of
 * two callers naming the same held attempt exactly one is handed the step.
 *   free                         → held(attempt), `begun`
 *   held(a), asked by a          → unchanged, `begun` (its first answer was lost)
 *   held(a), retryOf = a         → held(attempt, retried, operationId passed else a's), `begun`
 *   held(a), asked by another    → unchanged, `held(a, retried, operationId, holder)`
 *   done                         → `done`
 */
export async function beginMandateAttempt(storage: SlotStorage, use: AttemptIn & { at: number; retryOf?: string; operationId?: string; handoverFrom?: string }): Promise<MandateBeginV1> {
  const key = mandateSlotKey(use.mandateRef, use.stepNonce);
  const cur = (await storage.get(key)) as MandateSlotRowV1 | undefined;
  if (cur?.done) return { status: 'done' };
  // THE HAND-OVER (I5; REVIEW M-3): a specialist the parent handed this signed step to performs it ON THE PARENT'S BEHALF.
  // The parent's run began the slot and is now waiting on the specialist; the slot passes to the specialist's attempt —
  // atomically, once, only from the named parent holder — so exactly one of them performs and its completion is the step's.
  if (cur && use.handoverFrom !== undefined && cur.holder === use.handoverFrom && cur.attempt !== use.attempt && !cur.retried && !cur.from) {
    await storage.put(key, { holder: use.holder, attempt: use.attempt, at: use.at, done: false, retried: false, from: { holder: cur.holder, attempt: cur.attempt }, ...(cur.operationId !== undefined ? { operationId: cur.operationId } : {}) } satisfies MandateSlotRowV1);
    return { status: 'begun' };
  }
  if (!cur) {
    await storage.put(key, { holder: use.holder, attempt: use.attempt, at: use.at, done: false, retried: false, ...(use.operationId !== undefined ? { operationId: use.operationId } : {}) } satisfies MandateSlotRowV1);
    return { status: 'begun' };
  }
  if (cur.attempt === use.attempt) return { status: 'begun' };
  if (use.retryOf !== undefined && cur.attempt === use.retryOf) {
    const op = use.operationId ?? cur.operationId;
    await storage.put(key, { holder: use.holder, attempt: use.attempt, at: use.at, done: false, retried: true, ...(op !== undefined ? { operationId: op } : {}) } satisfies MandateSlotRowV1);
    return { status: 'begun' };
  }
  return { status: 'held', attempt: cur.attempt, retried: cur.retried, holder: cur.holder, ...(cur.operationId !== undefined ? { operationId: cur.operationId } : {}) };
}

/** The step's effect exists. Recorded whoever holds the attempt: a fact about the step, not a claim by the caller. */
export async function completeMandateAttempt(storage: SlotStorage, use: AttemptIn): Promise<void> {
  const key = mandateSlotKey(use.mandateRef, use.stepNonce);
  const cur = (await storage.get(key)) as MandateSlotRowV1 | undefined;
  await storage.put(key, { holder: cur?.holder ?? use.holder, attempt: cur?.attempt ?? use.attempt, at: cur?.at ?? 0, done: true, retried: cur?.retried ?? false, ...(cur?.operationId !== undefined ? { operationId: cur.operationId } : {}), ...(cur?.from ? { from: cur.from } : {}) } satisfies MandateSlotRowV1);
}

/** The named attempt performed nothing. Frees only that attempt, only a first attempt, only while not done. */
export async function releaseMandateAttempt(storage: SlotStorage, use: AttemptIn): Promise<void> {
  const key = mandateSlotKey(use.mandateRef, use.stepNonce);
  const cur = (await storage.get(key)) as MandateSlotRowV1 | undefined;
  if (!cur || cur.done || cur.retried || cur.attempt !== use.attempt) return;
  // A handed-over step the specialist did not perform goes BACK to the parent's attempt, which still waits on it.
  if (cur.from) { await storage.put(key, { holder: cur.from.holder, attempt: cur.from.attempt, at: cur.at, done: false, retried: false, ...(cur.operationId !== undefined ? { operationId: cur.operationId } : {}) } satisfies MandateSlotRowV1); return; }
  await storage.delete(key);
}

/** The DO side of the slot routes: parse, validate, apply. `null` ⇒ the body is malformed (400). */
export async function handleMandateSlotOp(storage: SlotStorage, path: string, body: unknown): Promise<{ status: MandateBeginV1['status'] | 'ok'; answer?: MandateBeginV1 } | null> {
  const b = body as Partial<AttemptIn & { at: number; retryOf: string; operationId: string; handoverFrom: string }> | null;
  if (!b || typeof b.mandateRef !== 'string' || typeof b.stepNonce !== 'string' || typeof b.holder !== 'string' || !b.holder || typeof b.attempt !== 'string' || !b.attempt) return null;
  const use: AttemptIn = { mandateRef: b.mandateRef as Hex, stepNonce: b.stepNonce as Hex, holder: b.holder, attempt: b.attempt };
  if (path === MANDATE_USE_BEGIN_PATH) {
    if (typeof b.at !== 'number' || (b.retryOf !== undefined && typeof b.retryOf !== 'string') || (b.operationId !== undefined && typeof b.operationId !== 'string') || (b.handoverFrom !== undefined && (typeof b.handoverFrom !== 'string' || !b.handoverFrom))) return null;
    const answer = await beginMandateAttempt(storage, { ...use, at: b.at, ...(b.retryOf !== undefined ? { retryOf: b.retryOf } : {}), ...(b.operationId !== undefined ? { operationId: b.operationId } : {}), ...(b.handoverFrom !== undefined ? { handoverFrom: b.handoverFrom } : {}) });
    return { status: answer.status, answer };
  }
  if (path === MANDATE_USE_COMPLETE_PATH) { await completeMandateAttempt(storage, use); return { status: 'ok' }; }
  if (path === MANDATE_USE_RELEASE_PATH) { await releaseMandateAttempt(storage, use); return { status: 'ok' }; }
  return null;
}

/** The ledger a verifier is built with. `principalOf(mandateRef)` names the root delegator whose object holds the
 *  use (the caller knows the presented wires); `null` ⇒ the use cannot be recorded ⇒ a refusal. Every call fails
 *  closed: no binding, no answer, a non-200 or a malformed answer is a throw — the loop treats an unanswered `begin`
 *  as a park (`ledger-unanswered`), never as permission. */
export function durableMandateUseLedger(env: MandateUseEnv, principalOf: (mandateRef: Hex) => Address | null, opts: {
  /** This run is a specialist's, handed a step by the parent run named here (in-Worker `runHandoff`, its caller
   *  verified as the parent agent): its `begin` takes the slot over from that parent's attempt (I5; REVIEW M-3). */
  handoverFrom?: string;
} = {}): MandateUseLedger {
  const call = async (path: string, mandateRef: Hex, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const ns = env.A2A_TASKS;
    if (!ns) throw new Error('mandate-use ledger: no A2A_TASKS binding — a use that cannot be recorded is refused');
    const principal = principalOf(mandateRef);
    if (!principal) throw new Error('mandate-use ledger: the mandate names no principal to record its use under');
    const stub = ns.get(ns.idFromName(principal.toLowerCase()));
    const r = await stub.fetch(new Request(`https://a2a-task-do${path}`, { method: 'POST', headers: internalHeaders(env), body: JSON.stringify(body) }));
    const out = (await r.json().catch(() => null)) as Record<string, unknown> | null;
    if (!r.ok || !out || out.ok !== true) throw new Error(`mandate-use ledger: ${path.split('/').pop()} was not answered (${r.status})`);
    return out;
  };
  return {
    async claim({ mandateRef, stepNonce, holder }) {
      const body = await call(MANDATE_USE_CLAIM_PATH, mandateRef, { mandateRef, stepNonce, holder });
      if (typeof body.first !== 'boolean') throw new Error('mandate-use ledger: the claim was not answered');
      return body.first;
    },
    async begin(use) {
      const body = await call(MANDATE_USE_BEGIN_PATH, use.mandateRef, { ...use, ...(opts.handoverFrom ? { handoverFrom: opts.handoverFrom } : {}) });
      const a = body.answer as MandateBeginV1 | undefined;
      if (!a || (a.status !== 'begun' && a.status !== 'done' && !(a.status === 'held' && typeof a.attempt === 'string' && typeof a.retried === 'boolean'))) throw new Error('mandate-use ledger: begin was not answered');
      return a;
    },
    async complete(use) { await call(MANDATE_USE_COMPLETE_PATH, use.mandateRef, { ...use }); },
    async release(use) { await call(MANDATE_USE_RELEASE_PATH, use.mandateRef, { ...use }); },
  };
}
