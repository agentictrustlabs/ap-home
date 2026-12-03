// THE STANDING APPROVAL (spec 397 §11 × spec 448 rule 6) — what the Home and its runtime must agree on by construction.
//
// An act-as-me PAYMENT runs under her TREASURY's standing wire. The treasury is the chain's root, and a root is never its
// own second party (orchestration `judgeApprovals`), so the wire cannot stand in for the high-risk payment's approval.
// The second voice for a treasury act is the PERSON who stewards it, by her own signature: alongside each payment wire
// the template asks her to sign THIS record with her person account — bound to the wire's digest (which commits the
// payee, asset and cap), naming them again for the reader, with the wire's own expiry. A revoked wire revokes it (the
// verifier reads the wire's revocation); a record names exactly one wire. Evidence of her decision, never authority: the
// mandate chain is what authorizes; this only discharges the "second party" the risk class requires.
import { keccak256, toBytes } from 'viem';

export const STANDING_APPROVAL_TYPE = 'ap.standing-approval.v1' as const;

export interface StandingApprovalBodyV1 {
  type: typeof STANDING_APPROVAL_TYPE;
  /** The standing wire's digest (`StandingWireV1.ref`, the delegation hash). */
  wireRef: string;
  /** The act the wire covers. */
  capability: string;
  /** Payment bounds, as the wire states them (atomic units, decimal string). */
  payee?: string;
  asset?: string;
  maxAmount?: string;
  /** Unix seconds: the wire's own expiry. */
  validUntil: number;
  /** Her PERSON account — the steward who decides. Never the treasury (the root). */
  approver: string;
}
export interface StandingApprovalV1 extends StandingApprovalBodyV1 { signature: string }

const lc = (v: string | undefined) => (v === undefined ? undefined : v.toLowerCase());

/** keccak256 over the canonical JSON of the body (keys sorted, addresses and hashes lower-cased). What she signs. */
export function standingApprovalDigest(b: StandingApprovalBodyV1): `0x${string}` {
  const canon = {
    approver: lc(b.approver), asset: lc(b.asset) ?? null, capability: b.capability, maxAmount: b.maxAmount ?? null,
    payee: lc(b.payee) ?? null, type: b.type, validUntil: b.validUntil, wireRef: lc(b.wireRef),
  };
  return keccak256(toBytes(JSON.stringify(canon)));
}

/** A record read from the wire is shape-checked; anything else is not one. */
export function asStandingApproval(v: unknown): StandingApprovalV1 | null {
  const r = v as Partial<StandingApprovalV1> | null;
  if (!r || r.type !== STANDING_APPROVAL_TYPE) return null;
  if (typeof r.wireRef !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r.wireRef)) return null;
  if (typeof r.capability !== 'string' || !r.capability || typeof r.approver !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(r.approver)) return null;
  if (!Number.isSafeInteger(r.validUntil) || typeof r.signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(r.signature)) return null;
  for (const k of ['payee', 'asset', 'maxAmount'] as const) if (r[k] !== undefined && typeof r[k] !== 'string') return null;
  return r as StandingApprovalV1;
}

/** Where a signed record is kept: her own vault, keyed by the wire it approves. */
export const standingApprovalRecordType = (wireRef: string) => `act.standing-approval:${wireRef.toLowerCase()}`;
