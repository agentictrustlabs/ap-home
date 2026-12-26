// Spec 466 L1: one kept verdict per reading.
import { describe, expect, it } from 'vitest';
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';
import { keepVerdict, MAX_KEPT_VERDICTS } from '../src/estate-issuer-composition.js';

const T = 1_800_000_000_000;
const verdict = (n: number, observedAtMs: number) => ({
  issuer: 'eip155:41:0x' + '1'.repeat(40), observerId: 'eip155:42:0x' + 'b'.repeat(40), sequence: 3, receiptDigest: ('0x' + String(n).repeat(64)) as Hex32,
  observerRef: 'sha256:' + String(n).repeat(64), authenticated: true, independent: true, finalized: true, pending: false, observedAtMs, freshUntilMs: observedAtMs + 300_000,
});

describe('the verdicts the clock keeps', () => {
  it('keeps a new reading beside the one before it, newest first', () => {
    const first = keepVerdict(undefined, verdict(1, T), T + 20_000);
    expect(first.map((v) => v.receiptDigest[2])).toEqual(['1']);
    const both = keepVerdict(first, verdict(2, T + 120_000), T + 140_000);
    expect(both.map((v) => v.receiptDigest[2])).toEqual(['2', '1']);
  });

  it('replaces the verdict of the same reading and drops one past its own limit', () => {
    const kept = [verdict(2, T + 120_000), verdict(1, T)];
    // The same reading verified again (a retry): one verdict for it, the later one.
    const again = keepVerdict(kept, { ...verdict(2, T + 120_000), freshUntilMs: T + 400_000 }, T + 160_000);
    expect(again.map((v) => [v.receiptDigest[2], v.freshUntilMs])).toEqual([['2', T + 400_000], ['1', T + 300_000]]);
    // At its `freshUntilMs` a verdict is gone, and not before.
    expect(keepVerdict(kept, verdict(3, T + 240_000), T + 299_999).map((v) => v.receiptDigest[2])).toEqual(['3', '2', '1']);
    expect(keepVerdict(kept, verdict(3, T + 240_000), T + 300_000).map((v) => v.receiptDigest[2])).toEqual(['3', '2']);
  });

  it('never keeps more than four, and reads a store that held something else as empty', () => {
    let kept: ReturnType<typeof keepVerdict> = [];
    for (let n = 1; n <= 6; n++) kept = keepVerdict(kept, verdict(n, T + n * 1_000), T + 10_000);
    expect(kept).toHaveLength(MAX_KEPT_VERDICTS);
    expect(kept.map((v) => v.receiptDigest[2])).toEqual(['6', '5', '4', '3']);
    expect(keepVerdict({ receiptDigest: 'x' } as never, verdict(1, T), T)).toHaveLength(1);
    expect(keepVerdict([null, { freshUntilMs: 'soon' }] as never, verdict(1, T), T)).toHaveLength(1);
  });
});
