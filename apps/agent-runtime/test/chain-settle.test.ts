// An approval made a moment ago is given a few seconds to reach the node a read lands on; nothing else waits.
import { describe, it, expect } from 'vitest';
import { verifyAllowingSettle } from '../src/chain-settle.js';

const noSleep = async () => {};
/** A chain whose reads say false `lag` times, then true. */
const lagging = (lag: number) => { let n = 0; return { read: async () => n++ >= lag, reads: () => n }; };

describe('a just-approved hash (0x03)', () => {
  it('verifies once the node catches up — not refused on the first stale read', async () => {
    const c = lagging(2);
    expect(await verifyAllowingSettle(c.read, '0x03', { sleep: noSleep })).toBe(true);
    expect(c.reads()).toBe(3);
  });
  it('is refused when it never lands, after a bounded number of reads', async () => {
    const c = lagging(99);
    expect(await verifyAllowingSettle(c.read, '0x03', { sleep: noSleep, tries: 5 })).toBe(false);
    expect(c.reads()).toBe(5);
  });
  it('a read that throws counts as not yet', async () => {
    let n = 0;
    const read = async () => { if (n++ === 0) throw new Error('rpc'); return true; };
    expect(await verifyAllowingSettle(read, '0x03', { sleep: noSleep })).toBe(true);
  });
});

describe('any other signature', () => {
  it('is answered by its first read — a key signature does not become valid later', async () => {
    const c = lagging(1);
    expect(await verifyAllowingSettle(c.read, '0xabcdef', { sleep: noSleep })).toBe(false);
    expect(c.reads()).toBe(1);
  });
});

import { submitUntilRun } from '../src/chain-settle.js';

describe('a userOp that is not in its receipt', () => {
  const OURS = { ok: true }; const NOT_IN_IT = { ok: false, matched: false };
  it('is sent again while the account nonce says it never ran — and is ours once it does', async () => {
    let sends = 0;
    const out = await submitUntilRun({ submit: async () => ++sends, judge: (n) => (n < 2 ? NOT_IN_IT : OURS), nonceNow: async () => 7n, opNonce: 7n });
    expect(out.ran).toBe('here'); expect(sends).toBe(2);
  });
  it('the nonce moved but every send came back without our op: SUPERSEDED — another op spent it, ours ran nowhere', async () => {
    // Was 'elsewhere' (success). A moved nonce says some op of the account ran, not that ours did (2026-12-02, AA25).
    let sends = 0;
    const out = await submitUntilRun({ submit: async () => ++sends, judge: () => NOT_IN_IT, nonceNow: async () => 8n, opNonce: 7n });
    expect(out.ran).toBe('superseded'); expect(sends).toBe(1);
  });
  it('never runs: said so after a bounded number of sends — never reported as done', async () => {
    let sends = 0;
    const out = await submitUntilRun({ submit: async () => ++sends, judge: () => NOT_IN_IT, nonceNow: async () => 7n, opNonce: 7n, tries: 3 });
    expect(out.ran).toBe('not-run'); expect(sends).toBe(3);
  });
  it('a receipt that names our op (ok or reverted) is judged by the caller, not sent again', async () => {
    let sends = 0;
    const out = await submitUntilRun({ submit: async () => ++sends, judge: () => ({ ok: false, matched: true }), nonceNow: async () => 7n, opNonce: 7n });
    expect(out.ran).toBe('here'); expect(sends).toBe(1);
  });
});

describe('a send that throws', () => {
  it('is judged by the nonce like a missing op: sent again, then ours', async () => {
    let sends = 0;
    const out = await submitUntilRun({ submit: async () => { if (++sends === 1) throw new Error('nonce too low'); return sends; }, judge: () => ({ ok: true }), nonceNow: async () => 7n, opNonce: 7n });
    expect(out.ran).toBe('here'); expect(sends).toBe(2);
  });
  it('that keeps throwing is said as not run, with the reason — never thrown on as a bare error', async () => {
    const out = await submitUntilRun({ submit: async () => { throw new Error('nonce too low'); }, judge: () => ({ ok: true }), nonceNow: async () => 7n, opNonce: 7n, tries: 2 });
    expect(out).toMatchObject({ ran: 'not-run', attempts: 2, error: 'nonce too low' });
  });
});

describe('a send that never confirms (a replaced transaction is never mined)', () => {
  it('is given up on after its limit, and the nonce decides — here it ran elsewhere', async () => {
    const out = await submitUntilRun({ submit: () => new Promise<number>(() => {}), judge: () => ({ ok: true }), nonceNow: async () => 8n, opNonce: 7n, sendTimeoutMs: 10, lateReceiptMs: 10 });
    expect(out).toMatchObject({ ran: 'elsewhere', attempts: 1 });
  });
  it('never confirming and never running is said, in bounded time', async () => {
    const t0 = Date.now();
    const out = await submitUntilRun({ submit: () => new Promise<number>(() => {}), judge: () => ({ ok: true }), nonceNow: async () => 7n, opNonce: 7n, sendTimeoutMs: 10, tries: 3 });
    expect(out).toMatchObject({ ran: 'not-run', attempts: 3, error: 'no receipt in 0 s' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

// Spec 448 / audit T1-authority-keys-6 at the pin bump: the account client now REJECTS a mined op whose inner call reverted
// (`UserOperationFailedError`). Read as a send error, that op — which ran HERE and reverted — became "effect uncertain".
// NEGATIVE TWIN: the rejection is turned back into its receipt and judged by the same rule (our op in it, reverted ⇒ ran
// here, failed); any other error is unchanged.
describe('a rejected op is judged from its own receipt (audit T1-authority-keys-6)', async () => {
  const { UserOperationFailedError } = await import('@agenticprimitives/agent-account');
  const { receiptOfRejectedOp } = await import('../src/chain-settle.js');
  const TX = `0x${'7'.repeat(64)}` as const;
  const failed = () => new UserOperationFailedError('0x0000000000000000000000000000000000000001', 7n, TX, 'inner call reverted');
  it('the op ran here and reverted: submitUntilRun reports ran = here with the failed judgement, not "elsewhere"', async () => {
    const REVERTED = { ok: false, matched: true };
    const out = await submitUntilRun({
      submit: async () => { try { throw failed(); } catch (e) { return receiptOfRejectedOp(e, async (h) => ({ tx: h })); } },
      judge: (r) => ((r as { tx?: string }).tx === TX ? REVERTED : NOT_IN_IT), nonceNow: async () => 8n, opNonce: 7n,
    });
    expect(out.ran).toBe('here');
    expect(out.inner).toEqual(REVERTED);
    // the twin: the same rejection left as a throw is read as an unseen send, and the moved nonce says "elsewhere"
    const asThrow = await submitUntilRun({ submit: async () => { throw failed(); }, judge: () => NOT_IN_IT, nonceNow: async () => 8n, opNonce: 7n, lateReceiptMs: 0 });
    expect(asThrow.ran).not.toBe('here');
  });
  it('any other error is rethrown unchanged', async () => {
    await expect(receiptOfRejectedOp(new Error('nonce too low'), async () => ({}))).rejects.toThrow('nonce too low');
  });
});
