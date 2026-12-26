import { describe, expect, it } from 'vitest';
import { TransactionReceiptNotFoundError, type Hex } from 'viem';
import { receiptOf } from './receipt.js';

const hash = `0x${'1'.repeat(64)}` as Hex;
const none = () => { throw new TransactionReceiptNotFoundError({ hash }); };
function clock() { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; }
const pub = (answers: Array<() => unknown>) => { let i = 0; return { asked: () => i, getTransactionReceipt: async () => answers[Math.min(i++, answers.length - 1)]!() } as never as Parameters<typeof receiptOf>[0] & { asked(): number }; };

describe('a receipt asked for by its hash (Ring 0 spec 466 L21)', () => {
  it('returns it as soon as it is there, and never looks at a block number', async () => {
    const c = clock(), p = pub([none, none, () => ({ transactionHash: hash })]);
    expect(await receiptOf(p, hash, c)).toEqual({ transactionHash: hash });
    expect(c.now()).toBe(500);
  });
  it('asks a failed read again, and reports one that keeps failing', async () => {
    const down = () => { throw new Error('gateway'); };
    expect(await receiptOf(pub([down, none, down, () => ({ ok: 1 })]), hash, clock())).toEqual({ ok: 1 });
    await expect(receiptOf(pub([down]), hash, clock())).rejects.toThrow('gateway');
  });
  it('stops at its time limit', async () => {
    const c = clock();
    await expect(receiptOf(pub([none]), hash, { ...c, timeoutMs: 1000 })).rejects.toThrow(/no receipt/);
    expect(c.now()).toBe(1000);
  });
});
