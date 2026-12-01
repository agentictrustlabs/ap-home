import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { assertUserOpFeeCap, feeCappedSend, userOpFeeCapRefusal, UserOpFeeCapError } from './userop-fee-cap.js';

const u128 = (n: bigint) => n.toString(16).padStart(32, '0');
const pack = (hi: bigint, lo: bigint) => '0x' + u128(hi) + u128(lo);
const GWEI = 1_000_000_000n;
const PM = '0x' + 'ab'.repeat(20);

/** What @agenticprimitives/agent-account builds: priority 0.1 gwei, max fee base(0) + 0.2 gwei. */
const ours = (o: Partial<Record<string, unknown>> = {}) => ({
  gasFees: pack(GWEI / 10n, GWEI / 5n),
  accountGasLimits: pack(600_000n, 2_000_000n),
  preVerificationGas: '100000',
  paymasterAndData: PM + u128(50_000n) + u128(0n) + 'deadbeef',
  ...o,
});

describe('one client-built op cannot drain the paymaster (2026-11-22)', () => {
  it('passes the ops our own client builds, including a large call', () => {
    expect(userOpFeeCapRefusal(ours())).toBeNull();
    expect(userOpFeeCapRefusal(ours({ accountGasLimits: pack(1_000_000n, 15_000_000n) }))).toBeNull();
  });
  it('refuses a priority fee or max fee above the ceiling', () => {
    expect(userOpFeeCapRefusal(ours({ gasFees: pack(10n ** 18n, 10n ** 18n) }))).toMatch(/gas price/);
    expect(userOpFeeCapRefusal(ours({ gasFees: pack(GWEI / 10n, 2n * GWEI) }))).toMatch(/gas price/);
  });
  it('refuses huge gas limits at an allowed price (worst case over 0.01 ETH)', () => {
    expect(userOpFeeCapRefusal(ours({ gasFees: pack(GWEI, GWEI), accountGasLimits: pack(10n ** 7n, 10n ** 7n) }))).toMatch(/could cost/);
  });
  it('counts the paymaster gas limits in the worst case', () => {
    const big = PM + u128(5n * 10n ** 6n) + u128(5n * 10n ** 6n);
    expect(userOpFeeCapRefusal(ours({ gasFees: pack(GWEI, GWEI), accountGasLimits: pack(1n, 1n), paymasterAndData: big }))).toMatch(/could cost/);
  });
  it('refuses malformed gas fields rather than guessing', () => {
    expect(userOpFeeCapRefusal(ours({ gasFees: '0x12' }))).toMatch(/malformed/);
    expect(userOpFeeCapRefusal(ours({ accountGasLimits: undefined }))).toMatch(/malformed/);
    expect(userOpFeeCapRefusal(ours({ preVerificationGas: 'lots' }))).toMatch(/malformed/);
  });
  it('takes per-estate ceilings, and ignores unusable ones', () => {
    expect(userOpFeeCapRefusal(ours(), { USEROP_MAX_FEE_PER_GAS_WEI: '100000000' })).toMatch(/gas price/);
    expect(userOpFeeCapRefusal(ours(), { USEROP_MAX_COST_WEI: '1000' })).toMatch(/could cost/);
    expect(userOpFeeCapRefusal(ours(), { USEROP_MAX_FEE_PER_GAS_WEI: 'x', USEROP_MAX_COST_WEI: '0' })).toBeNull();
  });
});

describe('the ceiling is over the base fee, so a busy chain does not refuse our own ops', () => {
  it('our op at a 5 gwei base fee (max fee base + 0.2 gwei) passes once the base fee is known', async () => {
    const op = ours({ gasFees: pack(GWEI / 10n, 5n * GWEI + GWEI / 5n) });
    expect(userOpFeeCapRefusal(op)).toMatch(/gas price/); // at base fee 0 it looks over the ceiling...
    expect(userOpFeeCapRefusal(op, {}, 5n * GWEI)).toBeNull(); // ...and is not, at the real base fee
    const read = vi.fn(async () => 5n * GWEI);
    await expect(assertUserOpFeeCap(op, {}, read)).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('the priority fee stays absolute, and the max fee may not go more than the ceiling over the base fee', () => {
    expect(userOpFeeCapRefusal(ours({ gasFees: pack(2n * GWEI, 7n * GWEI) }), {}, 5n * GWEI)).toMatch(/gas price/);
    expect(userOpFeeCapRefusal(ours({ gasFees: pack(GWEI / 10n, 6n * GWEI + 1n) }), {}, 5n * GWEI)).toMatch(/gas price/);
  });
  it('reads no base fee for an op within the ceiling, and keeps refusing when the read fails', async () => {
    const read = vi.fn(async () => 0n);
    await expect(assertUserOpFeeCap(ours(), {}, read)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const failing = vi.fn(async () => { throw new Error('rpc down'); });
    await expect(assertUserOpFeeCap(ours({ gasFees: pack(10n ** 18n, 10n ** 18n) }), {}, failing)).rejects.toBeInstanceOf(UserOpFeeCapError);
  });
});

describe('the submit path is behind the ceiling (PR #30 review: one check, every route)', () => {
  it('feeCappedSend never calls send for an op over the ceiling, and passes ours through', async () => {
    const sent: unknown[] = [];
    const send = feeCappedSend(async (op: Record<string, unknown>, who: string) => { sent.push([op, who]); return 'receipt'; }, {});
    await expect(send(ours({ gasFees: pack(10n ** 18n, 10n ** 18n) }), 'relayer')).rejects.toMatchObject({ code: 'fee_cap', reason: expect.stringMatching(/gas price/) });
    expect(sent).toHaveLength(0);
    await expect(send(ours(), 'relayer')).resolves.toBe('receipt');
    expect(sent).toHaveLength(1);
  });

  // Pinned in the source: the check lives in accountClient's ONE send (queued and direct), every submit goes
  // through accountClient, and team genesis (/harness/run) submits through it too.
  const SRC = readFileSync(new URL('./index.ts', import.meta.url), 'latin1');
  const ACCOUNT_CLIENT = SRC.slice(SRC.indexOf('function accountClient(env: Env)'), SRC.indexOf('function teamGenesisDeps('));
  it('accountClient wraps both submit methods in feeCappedSend (ap-home: no relay queue)', () => {
    expect(ACCOUNT_CLIENT).toContain('client.submitDeployUserOp = feeCappedSend(deploy, env as never, readBaseFee)');
    expect(ACCOUNT_CLIENT).toContain('client.submitCallUserOp = feeCappedSend(call, env as never, readBaseFee)');
  });
  it('nothing else in index.ts sends a userOp around it', () => {
    const outside = SRC.replace(ACCOUNT_CLIENT, '');
    expect(outside).not.toMatch(/\.sendUserOps\(|RELAY_QUEUE_DO\.get\(|new BundlerClient\(/);
  });
  it("team genesis (/harness/run) submits through accountClient, so the harness path is capped", () => {
    const deps = SRC.slice(SRC.indexOf('function teamGenesisDeps('), SRC.indexOf('function teamGenesisDeps(') + 12_000);
    expect(deps).toMatch(/async submit\(userOp\) \{[\s\S]{0,300}accountClient\(env\)\.submitDeployUserOp\(/);
  });
  it('nothing else in src sends an op', () => {
    const files = (readdirSync(new URL('.', import.meta.url), { recursive: true }) as string[])
      .map((f) => String(f).split(String.fromCharCode(92)).join('/'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const senders = files.filter((f) => /\.sendUserOps\(|new BundlerClient\(|RELAY_QUEUE_DO/.test(readFileSync(new URL('./' + f, import.meta.url), 'latin1')));
    expect(senders).toEqual([]);
  });
  it('submitUntilRun resends nothing over the ceiling, and /harness/authorize answers it with 400 fee_cap', () => {
    expect(readFileSync(new URL('./chain-settle.ts', import.meta.url), 'latin1')).toContain('if (e instanceof UserOpFeeCapError) throw e;');
    const authorize = SRC.slice(SRC.indexOf("app.post('/harness/authorize'"), SRC.indexOf('// Phase A', SRC.indexOf("app.post('/harness/authorize'")));
    expect(authorize).toMatch(/sent = await submitUntilRun\([\s\S]*accountClient\(c\.env\)\.submitCallUserOp\([\s\S]*e instanceof UserOpFeeCapError\) return c\.json\(\{ ok: false, error: 'fee_cap'/);
  });
});
