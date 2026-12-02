// Audit 2026-12-02 P6-4 — an act-as-me payment cap is exact in the asset's own decimals; the words read them from the coin record.
import { describe, it, expect } from 'vitest';
import { capUnits, actWireWords, PAYMENT_CAPABILITY } from './act-as-me';
import { COINS } from './coins';

describe('capUnits', () => {
  it('is exact where a float is not', () => {
    expect(capUnits('0.29', { decimals: 6 })).toBe(290_000n);
    expect(capUnits('9007199254.740993', { decimals: 6 })).toBe(9_007_199_254_740_993n);
    expect(capUnits('1.5', { decimals: 18 })).toBe(1_500_000_000_000_000_000n);
  });
  it('refuses zero, negatives, junk and more decimals than the coin has', () => {
    for (const t of ['0', '-1', 'abc', '1e3', '', '1.0000001']) expect(capUnits(t, { decimals: 6 })).toBeNull();
  });
});

describe('actWireWords', () => {
  it('reads decimals and symbol from the coin the wire names', () => {
    const shq = COINS.find((c) => c.symbol === 'SHQ') ?? COINS[0]!;
    const w = { capability: PAYMENT_CAPABILITY, requirement: { limits: { payee: '0x1234567890123456789012345678901234567890', asset: shq.address.toLowerCase(), maxAmount: (25n * 10n ** BigInt(shq.decimals) / 10n).toString() } } };
    expect(actWireWords(w)).toContain(`up to 2.5 ${shq.symbol}`);
  });
  it('an unknown asset is shown in atomic units, never as an assumed USDC', () => {
    const w = { capability: PAYMENT_CAPABILITY, requirement: { limits: { asset: '0x9999999999999999999999999999999999999999', maxAmount: '5000000' } } };
    expect(actWireWords(w)).not.toContain('USDC');
    expect(actWireWords(w)).toContain('5000000 atomic units');
  });
});
