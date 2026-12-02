/**
 * A REVERTED BUNDLE IS NOT A SUCCESS — `treasury.fund` reported `done` for tx 0x69b3c260… (faithchain 34348, block 184260,
 * 2026-12-02T22:25:57Z), whose status is 0. Three concurrent runs built three different ops for the shared harness SA
 * 0x4d4e… at nonce 2471; 0x3b9f2c25… landed one of them, and the other two bundles reverted
 * `FailedOp(0, "AA25 invalid account nonce")` with no logs. The account's nonce had moved (2472), so `submitUntilRun` read
 * "it ran elsewhere" and `executeAsServiceSa` returned the failed transaction's hash as the step's result.
 *
 * The receipts below are the REAL ones (eth_getTransactionReceipt on faithchain, logs verbatim).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { submitUntilRun } from '../src/chain-settle.js';
import { detectInnerOpFailure } from '../src/index.js';

const HARNESS_SA = '0x4d4e08989f779226a7cbde5afc5e6fc0b43e2069' as const;
const OP_NONCE = 2471n;

/** Ours: the treasury.fund bundle — status 0, no logs (the replay reverts FailedOp(0, "AA25 invalid account nonce")). */
const OURS_REVERTED = {
  transactionHash: '0x69b3c260b1b492ea78de9053a05c77c5339c6e5cf7e25ffecf49521e25b3dcb6',
  status: 'reverted', blockNumber: 184260n, to: '0x107060f796bdf2495c6ce9074ed49fe785bffe0b', logs: [],
} as const;

/** Another run's op at the SAME nonce, which landed one block earlier: BeforeExecution, a delegation event, and its
 *  UserOperationEvent (sender 0x4d4e…, nonce 0x9a7 = 2471, success 1). */
const THEIRS_LANDED = {
  transactionHash: '0x3b9f2c257b12fbbf1eef21a472b69feb4f03223f109904b969e0fb7a8df32bfa',
  status: 'success', blockNumber: 184259n, to: '0x107060f796bdf2495c6ce9074ed49fe785bffe0b',
  logs: [
    { address: '0x107060f796bdf2495c6ce9074ed49fe785bffe0b', topics: ['0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972'], data: '0x' },
    { address: '0xd10afacfee0651fca51367f3a2876d371e06c328', topics: ['0x181f4b0241410170d2e1b497f6e3fda83f99cb405e87c28b4946e5d28d1521bd', '0xa9922ae8caef63a3af0dbd3c485c344c78f8d82e082edafad727117706ffaa03', '0x0000000000000000000000004d4e08989f779226a7cbde5afc5e6fc0b43e2069', '0x11b4a1c8819e2eeb470d8b67123df2822c248d9d1c685c9e9f7d389988a6367a'], data: '0x0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006b109af3' },
    { address: '0x107060f796bdf2495c6ce9074ed49fe785bffe0b', topics: ['0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f', '0x696273c8783c749ccd5591cb569370ba0590f7876063460cc834bb7cc4588cdd', '0x0000000000000000000000004d4e08989f779226a7cbde5afc5e6fc0b43e2069', '0x00000000000000000000000079347e0fb5958adc70c59f46808d32216e90d4e1'], data: '0x00000000000000000000000000000000000000000000000000000000000009a700000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000179c842eda00000000000000000000000000000000000000000000000000000000000003f61a' },
  ],
} as const;

const judge = (r: unknown) => detectInnerOpFailure(r as never, { sender: HARNESS_SA });

describe('the reverted bundle of 2026-12-02 (tx 0x69b3c260…)', () => {
  it('carries no op of ours — the judge says so', () => {
    expect(judge(OURS_REVERTED)).toMatchObject({ ok: false, matched: false });
  });

  it('is SUPERSEDED, never "ran elsewhere": the nonce moved because another op spent it', async () => {
    const out = await submitUntilRun({ submit: async () => OURS_REVERTED, judge, nonceNow: async () => OP_NONCE + 1n, opNonce: OP_NONCE });
    expect(out.ran).toBe('superseded');
    expect(out.attempts).toBe(1);
  });

  it('negative twin: the op that DID land is ours when its receipt carries our UserOperationEvent (success)', async () => {
    expect(judge(THEIRS_LANDED)).toMatchObject({ ok: true, matched: true });
    const out = await submitUntilRun({ submit: async () => THEIRS_LANDED, judge, nonceNow: async () => OP_NONCE + 1n, opNonce: OP_NONCE });
    expect(out.ran).toBe('here');
  });

  it('only a send we never saw answer leaves "elsewhere" possible — and that is not a success', async () => {
    let n = 0;
    const out = await submitUntilRun({
      submit: async () => { if (n++ === 0) throw new Error('no receipt in 25 s'); return OURS_REVERTED; },
      judge, nonceNow: async () => (n === 0 ? OP_NONCE : OP_NONCE + 1n), opNonce: OP_NONCE,
    });
    expect(out.ran).toBe('elsewhere');
  });
});

describe('the service SA’s submit (executeAsServiceSa) — every value-moving harness invoker goes through it', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('executeAsServiceSa: async (sender, callData) => {'), src.indexOf('// ── ONE INVITE FLOW'));
  it('never returns a transaction hash for "superseded" or "elsewhere" — it throws, so the step is recorded as failed', () => {
    expect(body).toMatch(/if \(sent\.ran === 'superseded'\) throw new Error\(/);
    expect(body).toMatch(/if \(sent\.ran === 'elsewhere'\) throw new Error\(`effect uncertain/);
    expect(body).not.toMatch(/sent\.ran === 'elsewhere'\) return/);
  });
  it('returns a hash only after the judged receipt names our op and says success', () => {
    expect(body).toMatch(/if \(!inner\.ok\) throw new Error\(`redemption reverted on chain/);
  });
});
