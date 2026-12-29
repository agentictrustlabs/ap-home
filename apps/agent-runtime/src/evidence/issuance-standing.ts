// THE ESTATE ISSUER'S STANDING WIRE AND ITS CHILDREN (Ring 0 spec 465 §6.2.3, §6.3 rule 5; spec 410 §1).
//
// Membership and Email Verified are issued with no person in the loop, and the issuer (Connect) agent's only
// custodian is a key its runtime can already sign with. A mandate signed per credential by that key would be the
// runtime approving itself. So the issuer agent decides ONCE:
//
//   S       issuer agent → approver key A. `credential.issue`, for BOTH rows of the estate's table (each a
//           definition digest and a policy digest), one issuer facet, one evidence audience, both rule ids
//           (`custody-now-v1`, `mailbox-challenge-v1`). 30 days. No intent binding: it is a capability, never a
//           mandate, and nothing is issued on it alone.
//   child   A → issuer actor, derived per credential by the approver, bound to the credential's digest, 300 seconds.
//
// This file is the pure part of both: it builds S, the one call that approves it, and the pins; and it derives a
// child from S for one credential. It holds no key, sends nothing and reads no chain.
//
// THE CEREMONY, once per estate (the build tool runs it; `buildIssuanceStanding` is its one call here):
//   1. create key A at the key service (a secp256k1 key only the approver Worker's caller may use; see the report in
//      docs or `approverKeySigner` in estate-approver-worker.ts for the purpose and the caller shape);
//   2. call `buildIssuanceStanding({ issuer, approver: A, ... })`;
//   3. send `approve` as ONE user operation from the issuer agent (`approveDigest(hash(S))`, a self-call);
//   4. give the approver Worker `standing` (its `ISSUANCE_STANDING` variable), and put `pins` on every estate facet
//      of the authority's configuration and in the evidence broker's pins.
// A ROTATION of the issuer agent's custodian re-approves the same digest under the new custody epoch
// (`buildRotationBatch({ reapprove: [standingHash] })`). A RECOVERY re-approves nothing: issuance stops until the
// ceremony runs again with a new wire and new pins. `revoke` ends it at any time.
import { encodeFunctionData, type Address, type Hex } from 'viem';
import {
  APPROVED_DIGEST_SENTINEL, ISSUANCE_CAPABILITY, ISSUANCE_MANDATE_MAX_SECONDS, ISSUANCE_RAR_TYPE, buildStandingWire,
  deriveFromStanding, hashDelegation, isStandingWire, issuanceNeed, signedStandingWire,
  type Delegation, type EnforcerAddresses, type IssuanceStandingPins, type IssuanceStepV1, type IssuanceTypePin, type StandingWireV1,
} from '@agenticprimitives/delegation';
import { estateCredentialRowsAt, estateCredentialType } from '../estate-credential-types.js';

export const ISSUANCE_STANDING_TEMPLATE = 'estate-issuance';
/** How long a standing issuance wire runs. Issue a new one, with new pins, before it ends. */
export const ISSUANCE_STANDING_SECONDS = 30 * 24 * 60 * 60;
/** A child starts this many seconds before the approver's clock, so a verifier a moment behind still finds it live. */
const CHILD_SKEW_SECONDS = 5;

const ACCOUNT_DIGEST_ABI = [
  { type: 'function', name: 'approveDigest', stateMutability: 'nonpayable', inputs: [{ name: 'digest', type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'revokeDigest', stateMutability: 'nonpayable', inputs: [{ name: 'digest', type: 'bytes32' }], outputs: [] },
] as const;

const isAddress = (v: unknown): v is Address => typeof v === 'string' && /^0x(?!0{40}$)[0-9a-fA-F]{40}$/.test(v);
const isDigest = (v: unknown): v is Hex => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);

/** The rows this Home's estate issues as a standing wire names them, for one Home origin. */
export function estateIssuanceScope(homeOrigin: string): { types: IssuanceTypePin[]; ruleIds: string[] } {
  return {
    types: estateCredentialRowsAt(homeOrigin).map((row) => {
      const { definitionDigest, policyDigest } = row.profile(homeOrigin).pins;
      return { credentialTypeDigest: definitionDigest, policyDigest };
    }),
    ruleIds: estateCredentialRowsAt(homeOrigin).map((row) => row.ruleId),
  };
}

function reservedScope(homeOrigin: string) {
  const row = estateCredentialType('reserved');
  const { definitionDigest, policyDigest } = row.profile(homeOrigin).pins;
  return { types: [{ credentialTypeDigest: definitionDigest, policyDigest }], ruleIds: [row.ruleId] };
}

export interface IssuanceStandingInput {
  /** The estate's issuer (Connect) agent: the delegator, and the only agent the wire may be exercised for. */
  issuer: Address;
  /** A separate grant for reserved accounts. It can only cover its own policy and rule. */
  profile?: 'reserved';
  /** The approver key A: the delegate. Never the issuer actor and never the issuer agent. */
  approver: Address;
  /** The Home's own origin. The type and policy digests of both rows are derived from it. */
  homeOrigin: string;
  /** The type pairs as the operator pinned them on the authority's facets, when they are not the rows' own
   *  (a pinned earlier version of a definition or policy). Default: `estateIssuanceScope(homeOrigin).types`. */
  types?: IssuanceTypePin[];
  /** The evidence rules the wire covers, when it is not the estate's own (a separate, narrower wire names fewer).
   *  Default: every row's rule, `estateIssuanceScope(homeOrigin).ruleIds`. */
  ruleIds?: string[];
  /** The estate's vc+jwt facet key id (`issuer-key:vc-jose:<estate>-connect-1`), or the key id of another wire. */
  issuerKeyId: string;
  /** The evidence audience: the `aud` the key service's evidence verifier pins, and the authority's `audience`. */
  audience: string;
  chainId: number;
  delegationManager: Address;
  enforcers: EnforcerAddresses;
  /** Seconds. Default and maximum: 30 days. */
  validForSeconds?: number;
  /** A random 128-bit salt. Injected so a test can be deterministic. */
  salt?: bigint;
}

export interface IssuanceStanding {
  /** S, signed with the approved-digest sentinel. Valid on chain only once `approve` has landed. The approver
   *  Worker's `ISSUANCE_STANDING` variable is this value as JSON. */
  standing: StandingWireV1;
  /** hash(S): what the issuer agent approves, what a rotation re-approves, and what `revoke` ends. */
  standingHash: Hex;
  /** ONE call from the issuer agent to itself: `approveDigest(hash(S))`. The account derives the registry key
   *  under its current custody epoch (generation 3 or later). */
  approve: { to: Address; value: 0n; data: Hex };
  /** `revokeDigest(hash(S))`, also a self-call: issuance stops at the next check. */
  revoke: { to: Address; value: 0n; data: Hex };
  /** What the operator installs on every estate facet of the authority and in the evidence broker. */
  pins: IssuanceStandingPins;
  /** Unix seconds. The wire's window, as its timestamp caveat states it. */
  validAfter: number;
  validUntil: number;
}

/** Build S, its hash, the approval call and the pins. Pure: nothing is signed, sent or read. */
export function buildIssuanceStanding(input: IssuanceStandingInput): IssuanceStanding {
  const { issuer, approver, issuerKeyId, audience, chainId, delegationManager, enforcers } = input;
  const seconds = input.validForSeconds ?? ISSUANCE_STANDING_SECONDS;
  if (!isAddress(issuer) || !isAddress(approver) || !isAddress(delegationManager) || issuer.toLowerCase() === approver.toLowerCase())
    throw Error('issuance_standing_invalid: the issuer agent delegates to a separate approver key');
  if (!Number.isSafeInteger(chainId) || chainId < 1 || !/^issuer-key:[\w.:-]{1,189}$/.test(issuerKeyId) || !audience || audience.length > 256)
    throw Error('issuance_standing_invalid: a chain, an issuer facet and an evidence audience are required');
  if (!Number.isSafeInteger(seconds) || seconds < 3600 || seconds > ISSUANCE_STANDING_SECONDS)
    throw Error('issuance_standing_invalid: a standing wire runs for an hour to 30 days');
  if (input.profile !== undefined && (input.profile !== 'reserved' || input.types !== undefined || input.ruleIds !== undefined))
    throw Error('issuance_standing_invalid: a reserved approval has exactly one policy and rule');
  const scope = input.profile === 'reserved' ? reservedScope(input.homeOrigin) : estateIssuanceScope(input.homeOrigin);
  if (input.ruleIds && (!input.ruleIds.length || new Set(input.ruleIds).size !== input.ruleIds.length || input.ruleIds.some((r) => !scope.ruleIds.includes(r))))
    throw Error('issuance_standing_invalid: a wire names at least one of the estate\'s own evidence rules, each once');
  const built = buildStandingWire({
    template: ISSUANCE_STANDING_TEMPLATE, delegator: issuer, delegate: approver, capability: ISSUANCE_CAPABILITY,
    issuance: { types: input.types ?? scope.types, issuerKeyIds: [issuerKeyId], audiences: [audience], ruleIds: input.ruleIds ?? scope.ruleIds },
    validForSeconds: seconds, enforcers, chainId, delegationManager, ...(input.salt !== undefined ? { salt: input.salt } : {}),
  });
  if (!isStandingWire(built.delegation, enforcers.digestBinding) || built.standing.requirement.type !== ISSUANCE_RAR_TYPE)
    throw Error('issuance_standing_invalid: the wire built is not a standing issuance wire');
  const standingHash = built.standing.ref;
  const call = (functionName: 'approveDigest' | 'revokeDigest') =>
    ({ to: issuer, value: 0n as const, data: encodeFunctionData({ abi: ACCOUNT_DIGEST_ABI, functionName, args: [standingHash] }) });
  return {
    standing: signedStandingWire(built.standing, APPROVED_DIGEST_SENTINEL), standingHash,
    approve: call('approveDigest'), revoke: call('revokeDigest'),
    pins: { standingHash, approver: approver.toLowerCase() as Address },
    validAfter: built.standing.requirement.validAfter ?? 0, validUntil: built.standing.requirement.validUntil,
  };
}

/**
 * S as an installation holds it (JSON of `IssuanceStanding.standing`), checked before anything is derived from it:
 * it is a root issuance wire with no intent binding, signed by approved digest, and its stated reference is the hash
 * of its own terms. Throws `issuance_standing_invalid`. Whether it is approved on chain now is the verifier's read.
 */
export function parseIssuanceStanding(value: unknown): StandingWireV1 {
  try {
    const s = (typeof value === 'string' ? JSON.parse(value) : value) as StandingWireV1;
    const w = s.wire as { delegator?: unknown; delegate?: unknown; salt?: unknown; signature?: unknown; caveats?: unknown };
    if (s?.v !== 1 || s.capability !== ISSUANCE_CAPABILITY || s.requirement?.type !== ISSUANCE_RAR_TYPE || !isDigest(s.ref) ||
        !isAddress(w?.delegator) || !isAddress(w.delegate) || !isAddress(s.delegationManager) || !Number.isSafeInteger(s.chainId) ||
        w.signature !== APPROVED_DIGEST_SENTINEL || !Array.isArray(w.caveats) || !/^\d{1,78}$/.test(String(w.salt)) ||
        !isStandingWire(w as never, s.enforcers.digestBinding)) throw Error();
    const delegation = { ...w, salt: BigInt(String(w.salt)) } as unknown as Delegation;
    if (hashDelegation(delegation, s.chainId, s.delegationManager) !== s.ref) throw Error();
    return s;
  } catch { throw Error('issuance_standing_invalid'); }
}

/** The pins a standing wire answers to: its own hash and its delegate. */
export const standingPinsOf = (s: StandingWireV1): IssuanceStandingPins =>
  ({ standingHash: s.ref, approver: String(s.wire.delegate).toLowerCase() as Address });

/**
 * THE CHILD FOR ONE CREDENTIAL: A → issuer actor, bound to `step.credentialDigest`, 300 seconds, signed by `sign`
 * (the approver key, over the child's EIP-712 digest). `presented` is `[child, S]` as the authority takes them.
 * `{ ok: false }` when S is another agent's, does not cover the step, or its window does not cover now.
 */
export async function deriveIssuanceChild(standing: StandingWireV1, input: { actor: Address; step: IssuanceStepV1; now: number },
  sign: (digest: Hex) => Promise<Hex>) {
  const need = issuanceNeed({
    issuer: String(standing.wire.delegator) as Address, actor: input.actor, step: input.step,
    validAfter: input.now - CHILD_SKEW_SECONDS, validForSeconds: ISSUANCE_MANDATE_MAX_SECONDS,
  });
  const out = await deriveFromStanding(standing, need, sign);
  if (!out.ok) return out;
  const [wire, parent] = out.presented;
  return { ok: true as const, wire: wire!, standing: parent!, childRef: out.childRef,
    validUntil: Math.min(need.requirement.validUntil, standing.requirement.validUntil) };
}
