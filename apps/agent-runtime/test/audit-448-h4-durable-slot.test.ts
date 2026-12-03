// Audit 2026-12-02 H-4 (spec 448 rule 4) — THE DURABLE SLOT. A mandated step is performed at most once per signed step:
// `begin` names the attempt; a second attempt while the first is held is answered `held` (never `begun`); only a named
// hand-over (`retryOf`) passes it on; a retried attempt is never released; nothing is taken over on a timer. The durable
// ledger (the task object's storage behind `/internal/mandate-use/*`) must answer exactly what the package's reference
// ledger answers on every sequence — `createMemoryMandateUseLedger` is the contract (`slotTransition`).
// NEGATIVE TWIN: on the audited commit the runtime's ledger had only `claim`; `delegationMandateVerifier` refuses such a
// ledger at construction, and none of the slot functions below exist.
import { describe, it, expect } from 'vitest';
import { createMemoryMandateUseLedger, type MandateUseLedger } from '@agenticprimitives/delegation';
import { delegationMandateVerifier } from '@agenticprimitives/harness';
import {
  beginMandateAttempt, completeMandateAttempt, releaseMandateAttempt, durableMandateUseLedger, handleMandateSlotOp,
  MANDATE_USE_BEGIN_PATH, MANDATE_USE_SLOT_PATHS,
} from '../src/mandate-use-ledger.js';

const memStorage = () => {
  const m = new Map<string, unknown>();
  return { m, get: async (k: string) => structuredClone(m.get(k)), put: async (k: string, v: unknown) => { m.set(k, structuredClone(v)); }, delete: async (k: string) => m.delete(k) } as never as Pick<DurableObjectStorage, 'get' | 'put' | 'delete'> & { m: Map<string, unknown> };
};
const REF = `0x${'ab'.repeat(32)}` as const;
const NONCE = `0x${'cd'.repeat(32)}` as const;
const use = (attempt: string, holder = 'run-1') => ({ mandateRef: REF, stepNonce: NONCE, holder, attempt });

/** A ledger over the slot functions and an in-memory storage, the way the DO serves them. */
const durableOver = (storage: ReturnType<typeof memStorage>): Omit<MandateUseLedger, 'claim'> => ({
  begin: (u) => beginMandateAttempt(storage, u),
  complete: (u) => completeMandateAttempt(storage, u),
  release: (u) => releaseMandateAttempt(storage, u),
});

describe('the durable mandate slot (audit H-4, spec 448 rule 4)', () => {
  it('NEGATIVE TWIN: a second attempt while the first is held is answered held — it is never handed the step', async () => {
    const s = memStorage();
    expect(await beginMandateAttempt(s, { ...use('a1'), at: 1, operationId: 'op-1' })).toEqual({ status: 'begun' });
    expect(await beginMandateAttempt(s, { ...use('a2', 'run-2'), at: 2 })).toEqual({ status: 'held', attempt: 'a1', retried: false, holder: 'run-1', operationId: 'op-1' });
    // no timer: an hour later it is still held
    expect((await beginMandateAttempt(s, { ...use('a3', 'run-3'), at: 3_600_002 })).status).toBe('held');
  });

  it('the holder asking again is answered begun (its first answer was lost); a hand-over names the held attempt and is never released', async () => {
    const s = memStorage();
    await beginMandateAttempt(s, { ...use('a1'), at: 1, operationId: 'op-1' });
    expect(await beginMandateAttempt(s, { ...use('a1'), at: 2 })).toEqual({ status: 'begun' });
    expect(await beginMandateAttempt(s, { ...use('a2'), at: 3, retryOf: 'a1' })).toEqual({ status: 'begun' });
    await releaseMandateAttempt(s, use('a2'));
    expect(await beginMandateAttempt(s, { ...use('a3'), at: 4 })).toMatchObject({ status: 'held', attempt: 'a2', retried: true, operationId: 'op-1' });
  });

  it('a first attempt that performed nothing is released; another attempt cannot release it; done is final', async () => {
    const s = memStorage();
    await beginMandateAttempt(s, { ...use('a1'), at: 1 });
    await releaseMandateAttempt(s, use('x'));
    expect((await beginMandateAttempt(s, { ...use('a2'), at: 2 })).status).toBe('held');
    await releaseMandateAttempt(s, use('a1'));
    expect((await beginMandateAttempt(s, { ...use('a2'), at: 3 })).status).toBe('begun');
    await completeMandateAttempt(s, use('a2'));
    expect(await beginMandateAttempt(s, { ...use('a9'), at: 4, retryOf: 'a2' })).toEqual({ status: 'done' });
  });

  it('answers exactly what the reference ledger answers on 3,000 generated operation sequences', async () => {
    let seed = 0x5eed;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let seq = 0; seq < 3000; seq++) {
      const ref = createMemoryMandateUseLedger();
      const dur = durableOver(memStorage());
      const tokens: string[] = [];
      for (let i = 0; i < 12; i++) {
        const op = rnd(4);
        const attempt = op === 0 || !tokens.length ? `a${tokens.push(`a${tokens.length}`) - 1}` : tokens[rnd(tokens.length)]!;
        const u = use(attempt, `run-${rnd(3)}`);
        if (op <= 1) {
          const extra = { at: i, ...(rnd(2) ? { operationId: `op-${rnd(3)}` } : {}), ...(rnd(3) === 0 && tokens.length ? { retryOf: tokens[rnd(tokens.length)]! } : {}) };
          expect(await dur.begin({ ...u, ...extra })).toEqual(await ref.begin({ ...u, ...extra }));
        } else if (op === 2) { await dur.release(u); await ref.release(u); }
        else if (rnd(4) === 0) { await dur.complete(u); await ref.complete(u); }
      }
    }
  });

  it('the DO route refuses a body without an attempt; the slot paths are internal routes of their own', async () => {
    const s = memStorage();
    expect(await handleMandateSlotOp(s, MANDATE_USE_BEGIN_PATH, { mandateRef: REF, stepNonce: NONCE, holder: 'r', at: 1 })).toBeNull();
    expect(await handleMandateSlotOp(s, MANDATE_USE_BEGIN_PATH, { ...use('a1'), at: 1 })).toEqual({ status: 'begun', answer: { status: 'begun' } });
    expect(MANDATE_USE_SLOT_PATHS.size).toBe(3);
  });

  it('the harness verifier accepts the durable ledger (it refuses a claim-only ledger at construction)', () => {
    const env = { A2A_TASKS: undefined, INTERNAL_MARKER_SECRET: 'x' } as never;
    const build = (uses: MandateUseLedger) => delegationMandateVerifier({
      actor: '0x0000000000000000000000000000000000000001', principalFor: () => null, enforcers: {} as never, uses,
      checks: { delegationDigest: () => REF, isRevoked: async () => false, verifySignature: async () => false }, now: () => 0,
    } as never);
    expect(() => build(durableMandateUseLedger(env, () => null))).not.toThrow();
    expect(() => build({ claim: async () => true } as never)).toThrow();
  });

  it('a durable ledger with no binding fails closed on every call (never a silent begun)', async () => {
    const l = durableMandateUseLedger({ INTERNAL_MARKER_SECRET: 'x' } as never, () => '0x0000000000000000000000000000000000000002');
    await expect(l.begin({ ...use('a1'), at: 1 })).rejects.toThrow(/A2A_TASKS/);
    await expect(l.complete(use('a1'))).rejects.toThrow();
    await expect(l.release(use('a1'))).rejects.toThrow();
  });
});
