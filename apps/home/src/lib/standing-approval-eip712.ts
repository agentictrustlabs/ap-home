// THE STANDING APPROVAL, AS THE BROWSER BUILDS IT (aims-w2 H12; spec 397 §11 × spec 448 §0).
//
// The ONE definition is the harness's (`@agenticprimitives/harness` standing-approval: EIP-712, chain-bound). The Home's
// act-as-me template runs in the browser, and the harness's package entry also carries Worker-only code (`op-cost` reads
// `node:async_hooks`), which a client bundle cannot load; the harness publishes no browser-safe subpath for this record
// yet. So this file restates the typed data — field for field, domain for domain — and `standing-approval-eip712.test.ts`
// holds it byte-equal to the harness's digest and body for every shape (payment, non-value with bounds). Remove this file
// when the harness exports a browser-safe `./standing-approval` subpath (asked of Ring 0 in the fix report).
import { hashTypedData, keccak256, toBytes, zeroAddress, type Hex } from 'viem';
import type { StandingWireV1 } from '@agenticprimitives/delegation';

export const STANDING_APPROVAL_TYPE = 'ap.standing-approval.v1' as const;

export interface StandingApprovalBodyV1 {
  type: typeof STANDING_APPROVAL_TYPE;
  chainId: number;
  wireRef: string;
  capability: string;
  payee?: string;
  asset?: string;
  maxAmount?: string;
  bounds?: Record<string, string[]>;
  validUntil: number;
  approver: string;
}
export interface StandingApprovalV1 extends StandingApprovalBodyV1 { signature: string }

const TYPES = {
  StandingApproval: [
    { name: 'wireRef', type: 'bytes32' },
    { name: 'capability', type: 'string' },
    { name: 'payee', type: 'address' },
    { name: 'asset', type: 'address' },
    { name: 'maxAmount', type: 'uint256' },
    { name: 'boundsDigest', type: 'bytes32' },
    { name: 'validUntil', type: 'uint64' },
    { name: 'approver', type: 'address' },
  ],
} as const;
const lc = (s: unknown) => String(s ?? '').toLowerCase();

function canonicalBounds(b: Record<string, string[]> | undefined): Record<string, string[]> | undefined {
  if (!b) return undefined;
  const out: Record<string, string[]> = {};
  for (const k of Object.keys(b).sort()) out[k] = [...new Set((b[k] ?? []).map(lc))].sort();
  return Object.keys(out).length ? out : undefined;
}

/** The digest she signs: EIP-712 over the harness's typed data. */
export function standingApprovalDigest(b: StandingApprovalBodyV1): Hex {
  const bounds = canonicalBounds(b.bounds);
  return hashTypedData({
    domain: { name: 'AgenticPrimitives StandingApproval', version: '1', chainId: b.chainId },
    types: TYPES,
    primaryType: 'StandingApproval',
    message: {
      wireRef: lc(b.wireRef) as Hex, capability: b.capability,
      payee: (b.payee ? lc(b.payee) : zeroAddress) as Hex, asset: (b.asset ? lc(b.asset) : zeroAddress) as Hex,
      maxAmount: BigInt(b.maxAmount ?? '0'),
      boundsDigest: bounds ? keccak256(toBytes(JSON.stringify(bounds))) : (`0x${'00'.repeat(32)}` as Hex),
      validUntil: BigInt(b.validUntil), approver: lc(b.approver) as Hex,
    },
  });
}

/** The body she signs for a standing wire — its own act, payment bounds, chain and expiry, never wider. */
export function standingApprovalFor(standing: StandingWireV1, approver: string, opts: { validUntil?: number; bounds?: Record<string, string[]> } = {}): StandingApprovalBodyV1 {
  const limits = (standing.requirement.limits ?? {}) as { payee?: string; asset?: string; maxAmount?: string | bigint };
  const until = Math.min(opts.validUntil ?? standing.requirement.validUntil, standing.requirement.validUntil);
  const bounds = canonicalBounds(opts.bounds);
  return {
    type: STANDING_APPROVAL_TYPE, chainId: standing.chainId, wireRef: lc(standing.ref), capability: standing.capability,
    ...(limits.payee !== undefined ? { payee: lc(limits.payee), asset: lc(limits.asset), maxAmount: String(limits.maxAmount) } : {}),
    ...(bounds ? { bounds } : {}),
    validUntil: until, approver: lc(approver),
  };
}
