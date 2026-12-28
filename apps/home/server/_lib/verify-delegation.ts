// Server-side delegation verification (spec 230 silent re-auth / ADR-0019 runtime auth).
//
// THE DECISION LIVES IN `delegation.verifyLiveDelegation`. This file supplies only the app's chain
// reads — the retry policy for a just-deployed SA, and the approved-hash retry — which are genuinely
// app concerns and genuinely not the substrate's.
//
// IT USED TO DECIDE HERE, AND LOST THREE THINGS DOING SO (audit 2026-08-02):
//   1. NO revocation check. A revoked delegation minted a login-grade session.
//   2. NO caveat evaluation beyond timestamp. Every other caveat was ignored rather than fail-closed.
//   3. A `catch` around the timestamp decode that FELL THROUGH to the signature check — so malformed
//      terms meant no window was enforced at all.
// Its comment also described the terms as `abi.encode(uint128, uint128)` while the encoder emits
// `uint256` — the hazard of hand-decoding bytes one package away from the code that writes them.
import { HomeAccountClient } from '../../src/lib/estate-account-client';
import {
  hashDelegation,
  verifyLiveDelegation,
  type Delegation,
  type EnforcerAddressMap,
} from '@agenticprimitives/delegation';
import type { ObservedCheckAnswer } from '@agenticprimitives/delegation';
import { actReadsOf, isConfirmedEvidence, observedDelegationChecks } from '@ap-home/shared/authority-observations';
import { ESTATE_NAME } from '../../src/lib/domain';
import type { Address, Hex } from '@agenticprimitives/types';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';

export interface IncomingDelegation {
  delegator: Address;
  delegate: Address;
  authority: Hex;
  caveats: { enforcer: Address; terms: Hex; args?: Hex }[];
  salt: string;
  signature: Hex;
}

/** Verify a delegation was signed by `delegator` (ERC-1271) and is in its timestamp window.
 *
 *  Returns the canonical EIP-712 digest on success — same bytes the on-chain
 *  DelegationManager computes. Callers use the digest as a lookup key for binding
 *  the delegation to its originally-authorized client (silent-reauth gate; SEC-002).
 *
 *  SEC-011 (revised 2026-06-01): `isDeployed` is BOUNDED-retried, not polled. A
 *  just-enrolled SA briefly lags multi-node RPC views (the bundler-included node
 *  surfaces the deploy receipt + AccountDeployed event before read replicas catch
 *  up), so up to 4 retries × 500ms is the "bounded retry of the same call" allowed
 *  by ADR-0013. This is well below the 12–15s polling SEC-011's original wording
 *  was concerned about and avoids surfacing a `retry shortly` UX error for what is
 *  actually a replica-lag race during /oidc/grant (mid-onboarding, no relying-app
 *  retry loop present). At /token time the SA SHOULD already be visible, so the
 *  same bounded budget there is cheap (almost always satisfied on the first call).
 *  Fail-closed if not visible after the retry budget. */
export async function verifyDelegation(
  // `ESTATE_STAGE` + `LEGACY_VAULT_KEY_BINDINGS` (w2 defect 1): a delegator whose account implementation has no custody
  // epoch is verified only on a development Home whose estate declares the pre-reset allowance — and then fresh, every time.
  env: { RPC_URL?: string; ESTATE_STAGE?: string; LEGACY_VAULT_KEY_BINDINGS?: string },
  d: IncomingDelegation,
): Promise<{ ok: true; digest: Hex } | { ok: false; reason: string }> {
  if (!d?.delegator || !d.signature || !Array.isArray(d.caveats)) return { ok: false, reason: 'malformed delegation' };

  const delegation: Delegation = {
    delegator: d.delegator,
    delegate: d.delegate,
    authority: d.authority,
    caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: (c.args ?? '0x') as Hex })),
    salt: BigInt(d.salt),
    signature: d.signature,
  };
  const digest = hashDelegation(delegation, CHAIN_ID, CONTRACTS.delegationManager as Address);

  const accounts = new HomeAccountClient({
    rpcUrl: (env.RPC_URL || DEFAULT_RPC_URL),
    chainId: CHAIN_ID,
    entryPoint: CONTRACTS.entryPoint,
    factory: CONTRACTS.agentAccountFactory,
  });
  // ERC-1271 needs the delegator SA deployed + RPC-visible. SEC-011 (revised):
  // bounded retry of the SAME `isDeployed` call to ride out brief multi-node read-
  // replica lag (the bundler returns the receipt from the included node before
  // every replica has the block). Budget: 4 attempts × 500ms = max 2s, well below
  // the 12-15s polling the original wording rejected.
  const enforcers: EnforcerAddressMap = {
    delegationManager: CONTRACTS.delegationManager as Address,
    timestamp: CONTRACTS.timestampEnforcer as Address,
    value: CONTRACTS.valueEnforcer as Address,
    allowedTargets: CONTRACTS.allowedTargetsEnforcer as Address,
    allowedMethods: CONTRACTS.allowedMethodsEnforcer as Address,
    // The evaluator only recognises an enforcer that is IN this map; anything else is denied as
    // "unknown enforcer". Omitting these two meant every payment mandate — the whole point of the
    // x402-pay / poker-buyin templates — failed verification at /oidc/grant and /token with a reason
    // the member could do nothing about. PaymentEnforcer is stateful and judged on chain, so it is
    // inert here; DigestBinding is judged off chain against the step.
    payment: CONTRACTS.paymentEnforcer as Address,
    digestBinding: CONTRACTS.digestBindingEnforcer as Address,
  };

  let deployed = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await accounts.isDeployed(d.delegator)) {
      deployed = true;
      break;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 500));
  }
  if (!deployed) {
    return { ok: false, reason: 'delegator account not yet deployed (retry shortly)' };
  }
  // ── The decision: window + caveats + revocation + signature, all in `verifyLiveDelegation` ──────────
  // aims-w2 H2 (spec 450 §15) — each check returns its answer WITH the chain observation it rested on (the estate's
  // chain-state reader, act class: fresh, never remembered). Bounded retries of the SAME observed read (ADR-0013):
  //  - revocation: a public-RPC hiccup must not masquerade as an on-chain revocation (an unreadable chain used to
  //    surface as "delegation is revoked", a claim the person cannot act on) — up to 3 reads until one is confirmed;
  //  - B4 approved-hash grants (`0x03`): the `approveHash` userOp batched moments earlier may not be RPC-visible yet —
  //    up to 5 reads of the same signature check. A normal signed delegation is self-contained: one read.
  const reads = actReadsOf({
    CHAIN_ID: String(CHAIN_ID), RPC_URL: env.RPC_URL || DEFAULT_RPC_URL,
    DELEGATION_MANAGER: CONTRACTS.delegationManager, UNIVERSAL_SIGNATURE_VALIDATOR: CONTRACTS.universalSignatureValidator,
    ESTATE_ID: ESTATE_NAME || undefined,
    ESTATE_STAGE: env.ESTATE_STAGE, LEGACY_VAULT_KEY_BINDINGS: env.LEGACY_VAULT_KEY_BINDINGS,
  });
  const observed = observedDelegationChecks<Delegation>(reads, () => digest);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let revocation: ObservedCheckAnswer | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    revocation = await observed.isRevoked(delegation).catch(() => null);
    if (revocation && isConfirmedEvidence(revocation.observation as never)) break;
    revocation = null;
    if (attempt < 2) await sleep(500);
  }
  if (!revocation) return { ok: false, reason: 'revocation check unavailable (chain read failed) — please retry' };
  const approvedHash = d.signature.toLowerCase() === '0x03';
  let signature: ObservedCheckAnswer | null = null;
  for (let attempt = 0, attempts = approvedHash ? 5 : 1; attempt < attempts; attempt++) {
    signature = await observed.verifySignature({ signer: d.delegator, digest, signature: d.signature }).catch(() => null);
    if (signature?.answer && isConfirmedEvidence(signature.observation as never)) break;
    if (attempt < attempts - 1) await sleep(600);
  }
  const live = await verifyLiveDelegation({
    delegation,
    enforcers,
    now: Math.floor(Date.now() / 1000),
    checks: {
      delegationDigest: () => digest,
      isRevoked: async () => revocation!,
      verifySignature: async () => { if (!signature) throw new Error('the signature read failed'); return signature; },
    },
  });
  if (!live.ok) {
    return { ok: false, reason: /signature/.test(live.reason) ? `ERC-1271 verification failed against the delegator (${live.reason})` : live.reason };
  }
  return { ok: true, digest };
}
