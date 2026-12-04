// The asset a standing payment wire names (`issue-visitor-standing-wire.mts --asset`).
//
// 2026-12-03 (ap-federation gate:member-payment, third attempt): with `--deployment-file` naming faithchain's
// generation-4 manifest and no `--asset`, the script still wrote generation 1's mock USDC (`0xdaE0…`) into the wire, so
// the runtime's covering-wire check answered "requested authority is not a subset of the parent's" and no money moved.
// The asset is part of the contract set: it comes from the SAME record as the enforcers.
//
//   --asset 0x…            what the caller said (checked as an address)
//   --deployment-file f    that record's `mockUsdc`; a record without one REFUSES (never a default from another record)
//   neither                the built-in faithchain generation-1 constants' asset (the script's built-in contract set is
//                          generation 1 as a whole, so the default stays coherent with it)
export const GENERATION1_FAITHCHAIN_MOCK_USDC = '0xdaE09066A2cc32f6203605619137dcF01A9B49Ae';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function standingWireAsset(input: { flag?: string; deployment?: Record<string, unknown> | null; deploymentFile?: string }): { ok: true; asset: `0x${string}`; from: 'flag' | 'deployment' | 'built-in' } | { ok: false; error: string } {
  if (input.flag !== undefined) {
    return ADDRESS.test(input.flag) ? { ok: true, asset: input.flag as `0x${string}`, from: 'flag' } : { ok: false, error: `--asset ${JSON.stringify(input.flag)} is not an address` };
  }
  if (input.deployment) {
    const a = String(input.deployment.mockUsdc ?? '');
    if (!ADDRESS.test(a)) return { ok: false, error: `${input.deploymentFile ?? 'the deployment file'} names no mockUsdc — pass --asset explicitly (the wire's asset must be this record's, never another generation's default)` };
    return { ok: true, asset: a as `0x${string}`, from: 'deployment' };
  }
  return { ok: true, asset: GENERATION1_FAITHCHAIN_MOCK_USDC, from: 'built-in' };
}
