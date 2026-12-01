import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { paymasterPinRefusal, userOpFeeCapRefusal } from './userop-fee-cap.js';

// GC audit 2026-11-25, H-1 and H-2. The relay routes take what a caller built. Three things were the caller's to choose
// that must be the estate's: who sponsors the op, which origin a CSRF token is minted for, and which contract the
// custody relay calls with the relay key.
const u128 = (n: bigint) => n.toString(16).padStart(32, '0');
const pack = (hi: bigint, lo: bigint) => '0x' + u128(hi) + u128(lo);
const GWEI = 1_000_000_000n;
const OURS = '0x6bf70916C20A465fe804AF7b65B3Fd185fEf50c9'; // generation 4, verifying
const GEN3 = '0xF3ae0ca4743A3FCbb8d318C2c6f5a5553201BD35'; // generation 3, dev mode, the same EntryPoint
const op = (o: Partial<Record<string, unknown>> = {}) => ({
  gasFees: pack(GWEI / 10n, GWEI / 5n),
  accountGasLimits: pack(600_000n, 2_000_000n),
  preVerificationGas: '100000',
  paymasterAndData: OURS + u128(50_000n) + u128(0n) + 'deadbeef',
  ...o,
});
const env = { PAYMASTER: OURS };

describe('an op is sent only when this estate\'s paymaster sponsors it', () => {
  it('passes our own op, whatever the case of the address', () => {
    expect(userOpFeeCapRefusal(op(), env)).toBeNull();
    expect(userOpFeeCapRefusal(op({ paymasterAndData: OURS.toLowerCase() + u128(50_000n) + u128(0n) }), env)).toBeNull();
  });
  it('refuses an op that names the retired generation-3 paymaster', () => {
    expect(userOpFeeCapRefusal(op({ paymasterAndData: GEN3 + u128(50_000n) + u128(0n) }), env)).toMatch(/does not use/);
  });
  it('refuses an op with no paymaster, including the zero-fee one that would ride the relayer for free', () => {
    for (const pmd of ['0x', '', undefined, null, '0x1234']) {
      expect(userOpFeeCapRefusal(op({ paymasterAndData: pmd, gasFees: pack(0n, 0n) }), env), String(pmd)).toMatch(/names no paymaster/);
    }
  });
  it('is checked before the fee ceiling, so a refusal never depends on the gas fields', () => {
    expect(userOpFeeCapRefusal(op({ paymasterAndData: GEN3 + u128(0n) + u128(0n), gasFees: '0x12' }), env)).toMatch(/does not use/);
  });
  it('pins nothing on an estate that configures no paymaster', () => {
    for (const e of [{}, { PAYMASTER: '' }, { PAYMASTER: '0x' + '00'.repeat(20) }, { PAYMASTER: 'TODO' }]) {
      expect(paymasterPinRefusal(op({ paymasterAndData: GEN3 + u128(0n) + u128(0n) }), e)).toBeNull();
    }
  });
});

describe('the runtime\'s own routes', () => {
  const SRC = readFileSync(new URL('./index.ts', import.meta.url), 'latin1');
  it('the submit path hands the fee ceiling the estate env, which carries PAYMASTER', () => {
    expect(SRC).toContain('client.submitCallUserOp = feeCappedSend(call, env as never, readBaseFee)');
  });
  it('localhost is a CSRF origin only where no origin list is configured', () => {
    expect(SRC).toContain("const allowed: string[] = (c.env.ALLOWED_ORIGINS ?? '').trim() ? [] : ['http://127.0.0.1:5173', 'http://localhost:5173'];");
    expect(SRC).not.toMatch(/const allowed = \['http:\/\/127\.0\.0\.1:5173'/);
  });
  it('both custody relay routes send only to this estate\'s CustodyPolicy', () => {
    for (const route of ["app.post('/session/custody-schedule'", "app.post('/session/custody-apply'"]) {
      const i = SRC.indexOf(route);
      expect(i, route).toBeGreaterThan(-1);
      const body = SRC.slice(i, SRC.indexOf('wallet.writeContract(', i));
      expect(body, route).toContain("return c.json({ ok: false, error: 'custody_policy_not_configured' }, 503);");
      expect(body, route).toContain("if (custodyPolicy.toLowerCase() !== ours) return c.json({ ok: false, error: 'custody_policy_mismatch' }, 400);");
    }
  });
});
