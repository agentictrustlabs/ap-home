/**
 * A ceiling on what one client-built user operation may cost the paymaster (2026-11-22, interim until the
 * generation-4 paymaster's verifying mode).
 *
 * WHY. Several routes submit a user operation the CLIENT built: /account/submit-call-userop, /session/deploy/submit,
 * /harness/authorize (phase B) and team or organization genesis through /harness/run. The account's signature covers
 * the gas fields, but the client chooses them. On a chain whose base fee is 0 the EntryPoint charges
 * `gasUsed × maxPriorityFeePerGas` (capped by maxFeePerGas) to the paymaster's deposit, and pays it to the bundle's
 * beneficiary, our own relayer. A paymaster in dev mode sponsors without checking the op, so ONE op with an absurd
 * priority fee could move the whole deposit to the relayer and leave every later sponsored op failing
 * `AA31 paymaster deposit too low`: an outage, not a theft (the money lands in our relayer). This refuses, before
 * submitting, an op whose fees or worst-case cost no op of ours would ever have.
 *
 * WHERE. Once, in the runtime's single submit path (`accountClient`'s `send` in index.ts, which both the direct
 * bundler and the relay queue sit behind), so a route that submits an op cannot forget it (PR #30 review). It throws
 * `UserOpFeeCapError`; the HTTP routes answer that with 400 `fee_cap`. `submitUntilRun` (chain-settle.ts) rethrows it on
 * the first send instead of reading the nonce and sending again: the same op would be refused again.
 *
 * WHAT OURS LOOK LIKE. @agenticprimitives/agent-account builds every op with maxPriorityFeePerGas 0.1 gwei and
 * maxFeePerGas = baseFee + 0.2 gwei; the staging measurement was ~0.00025 ETH an op. The defaults below leave 10× and
 * ~40× headroom. Both can be set per estate (USEROP_MAX_FEE_PER_GAS_WEI, USEROP_MAX_COST_WEI).
 *
 * THE BASE FEE. The ceilings are on the part of the price ABOVE the chain's base fee, which is the part the client
 * picks: priority fee ≤ ceiling, max fee ≤ base fee + ceiling, and the worst case is costed at (max fee − base fee).
 * The base fee is read only when an op would otherwise be refused, so the usual path makes no extra call; on gcchain
 * (base fee 0) the result is the same as an absolute ceiling. Without this, a base fee above 0.8 gwei would have
 * refused our own ops. The base-fee part of the charge is the chain's price, bounded by its per-transaction gas cap.
 *
 * WHAT IT DOES NOT DO. Stop many ordinary-looking ops. That is a rate question, and the real fix is the verifying
 * paymaster, which sponsors only what the runtime signed.
 */
export const DEFAULT_MAX_FEE_PER_GAS_WEI = 1_000_000_000n; // 1 gwei
export const DEFAULT_MAX_COST_WEI = 10_000_000_000_000_000n; // 0.01 ETH

type Op = Record<string, unknown>;
const u128Pair = (v: unknown): [bigint, bigint] | null => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) return null;
  return [BigInt('0x' + v.slice(2, 34)), BigInt('0x' + v.slice(34))];
};
const big = (v: unknown): bigint | null => {
  try { return typeof v === 'bigint' ? v : typeof v === 'string' || typeof v === 'number' ? BigInt(v) : null; } catch { return null; }
};
const limit = (env: Record<string, unknown>, k: string, d: bigint) => {
  const v = env[k];
  if (typeof v !== 'string' || v.trim() === '') return d;
  try { const n = BigInt(v.trim()); return n > 0n ? n : d; } catch { return d; }
};
const MALFORMED = 'the operation has malformed gas fields';

/** Null when the op names this estate's paymaster (or the estate configures none); otherwise a reason. */
export function paymasterPinRefusal(op: Op, env: Record<string, unknown> = {}): string | null {
  const ours = typeof env.PAYMASTER === 'string' ? env.PAYMASTER.trim().toLowerCase() : '';
  if (!/^0x[0-9a-f]{40}$/.test(ours) || /^0x0{40}$/.test(ours)) return null; // no paymaster configured: nothing to pin
  const pmd = op.paymasterAndData;
  if (typeof pmd !== 'string' || !/^0x[0-9a-fA-F]*$/.test(pmd) || pmd.length < 42) return 'the operation names no paymaster; this service sends only operations its own paymaster sponsors';
  if (pmd.slice(0, 42).toLowerCase() !== ours) return 'the operation names a paymaster this service does not use';
  return null;
}

/**
 * Null when the op is within the ceiling; otherwise a reason, safe to show the caller. Malformed gas fields refuse.
 * `baseFeeWei` is the chain's current base fee (0 when unknown, which is the strictest reading).
 */
export function userOpFeeCapRefusal(op: Op, env: Record<string, unknown> = {}, baseFeeWei = 0n): string | null {
  // THE PAYMASTER IS OURS OR THE OP IS NOT SENT (GC audit 2026-11-25, H-1). The submit routes take an op the client
  // built, and nothing pinned who sponsors it: an op could name the retired generation-3 paymaster (dev mode, sponsors
  // anything, the same EntryPoint) or name none and ride our relayer's free transaction at a zero gas price. Every op
  // this service builds names `PAYMASTER`; an estate that sets it sends nothing else.
  const pin = paymasterPinRefusal(op, env);
  if (pin) return pin;
  const fees = u128Pair(op.gasFees); // packed: maxPriorityFeePerGas (high 128) | maxFeePerGas (low 128)
  const limits = u128Pair(op.accountGasLimits); // verificationGasLimit | callGasLimit
  const pvg = big(op.preVerificationGas);
  if (!fees || !limits || pvg === null || pvg < 0n) return MALFORMED;
  const base = baseFeeWei > 0n ? baseFeeWei : 0n;
  const [priority, maxFee] = fees;
  const maxFeeCap = limit(env, 'USEROP_MAX_FEE_PER_GAS_WEI', DEFAULT_MAX_FEE_PER_GAS_WEI);
  if (priority > maxFeeCap || maxFee > base + maxFeeCap) return `the operation's gas price is above this service's ceiling (${maxFeeCap} wei per gas over the base fee)`;
  // paymasterAndData: paymaster (20 bytes) | verificationGasLimit (16) | postOpGasLimit (16) | data
  let pmGas = 0n;
  const pmd = op.paymasterAndData;
  if (typeof pmd === 'string' && pmd.length >= 2 + 2 * 52) {
    if (!/^0x[0-9a-fA-F]*$/.test(pmd)) return MALFORMED;
    pmGas = BigInt('0x' + pmd.slice(42, 74)) + BigInt('0x' + pmd.slice(74, 106));
  }
  const overBase = maxFee > base ? maxFee - base : 0n;
  const worst = (limits[0] + limits[1] + pvg + pmGas) * overBase;
  const costCap = limit(env, 'USEROP_MAX_COST_WEI', DEFAULT_MAX_COST_WEI);
  if (worst > costCap) return `the operation could cost up to ${worst} wei over the base fee, above this service's ceiling of ${costCap}`;
  return null;
}

/** What the submit path throws for an op over the ceiling. Routes answer it with 400 `fee_cap` and `reason`. */
export class UserOpFeeCapError extends Error {
  readonly code = 'fee_cap' as const;
  constructor(readonly reason: string) {
    super(`fee_cap: ${reason}`);
    this.name = 'UserOpFeeCapError';
  }
}

/**
 * Throws `UserOpFeeCapError` when the op is over the ceiling. Checks at base fee 0 first (no chain call); only an op
 * that would be refused there reads the base fee (`readBaseFee`) and is checked again. A failed read keeps 0.
 */
export async function assertUserOpFeeCap(op: Op, env: Record<string, unknown>, readBaseFee?: () => Promise<bigint | null | undefined>): Promise<void> {
  let refusal = userOpFeeCapRefusal(op, env);
  if (refusal && refusal !== MALFORMED && readBaseFee) {
    const base = await readBaseFee().catch(() => null);
    if (base && base > 0n) refusal = userOpFeeCapRefusal(op, env, base);
  }
  if (refusal) throw new UserOpFeeCapError(refusal);
}

/** The runtime's submit, behind the ceiling: `send` is never called for an op over it. */
export function feeCappedSend<O, A extends unknown[], R>(
  send: (op: O, ...rest: A) => Promise<R>,
  env: Record<string, unknown>,
  readBaseFee?: () => Promise<bigint | null | undefined>,
): (op: O, ...rest: A) => Promise<R> {
  return async (op, ...rest) => {
    await assertUserOpFeeCap(op as unknown as Op, env, readBaseFee);
    return send(op, ...rest);
  };
}
