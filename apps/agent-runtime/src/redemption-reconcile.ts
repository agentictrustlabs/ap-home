// DID THIS STEP'S REDEMPTION LAND? — the one on-chain answer, read before a redemption is sent and after one fails.
//
// A payment has had this since spec 358 W4-tail (`PaymentEnforcer.isNonceUsed`). Every OTHER redemption the harness SA
// makes — `treasury.fund`, `treasury.primary.declare`, the revokes — carries the mandate's digest-binding caveat with a
// single-use step nonce (`keccak256("<intentDigest>:<operation>")`, spec 408 §1.4 / 410 §3), and the enforcer records it
// per redeemer: `DigestBindingEnforcer.isUsed(delegator, delegationHash, kind, redeemer, stepNonce)`. Read it:
//   · BEFORE sending — a resumed or re-planned step that already ran is a no-op, never a second mint;
//   · AFTER a send fails or is uncertain (a superseded nonce, a receipt that never came) — landed ⇒ done, reconciled;
//     not landed ⇒ "failed before effect"; unreadable ⇒ "outcome unknown". Unknown never becomes a second effect.
// readContract only. A generation-1 estate's binding carries no step nonce (32-byte args): there is nothing to read,
// and the caller's own error stands (null).
import { decodeAbiParameters, type Address, type Hex } from 'viem';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';

export const DIGEST_BINDING_IS_USED_ABI = [{
  type: 'function', name: 'isUsed', stateMutability: 'view',
  inputs: [{ name: 'delegator', type: 'address' }, { name: 'delegationHash', type: 'bytes32' }, { name: 'kind', type: 'bytes32' }, { name: 'redeemer', type: 'address' }, { name: 'stepNonce', type: 'bytes32' }],
  outputs: [{ type: 'bool' }],
}] as const;

export interface RedemptionProbe {
  readContract?: (args: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }) => Promise<unknown>;
  digestBinding: string;
  delegationManager: Address;
  chainId: number;
  /** The signed wire (its caveats' `args` are not part of its hash). */
  wire: Delegation;
  /** The caveats AS REDEEMED — the digest-binding one carries this step's `(presented, stepNonce)`. */
  caveats: ReadonlyArray<{ enforcer: string; terms: string; args?: string }>;
  /** Who calls `redeemDelegation` — the harness SA. */
  redeemer: Address;
}

/** The step's identity at the enforcer, or null when the wire binds no step nonce (generation 1) or carries no binding. */
export function redemptionIdentity(p: RedemptionProbe): { delegationHash: Hex; kind: Hex; stepNonce: Hex } | null {
  const c = p.caveats.find((x) => x.enforcer.toLowerCase() === p.digestBinding.toLowerCase());
  if (!c?.args || c.args.length !== 2 + 128 || !c.terms || c.terms.length < 2 + 64) return null;
  const [, stepNonce] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], c.args as Hex);
  const kind = `0x${c.terms.slice(2, 66)}` as Hex;
  // The same hash the payment's reconcile reads under (`hashDelegation(wire, …)`) — the hash the manager passes the hook.
  return { delegationHash: hashDelegation(p.wire, p.chainId, p.delegationManager), kind, stepNonce: stepNonce as Hex };
}

/** true = this step's redemption is on chain; false = it is not; null = there is no way to tell here. */
export async function redemptionLanded(p: RedemptionProbe): Promise<boolean | null> {
  const id = redemptionIdentity(p);
  if (!id || !p.readContract) return null;
  try {
    return (await p.readContract({ address: p.digestBinding as Address, abi: DIGEST_BINDING_IS_USED_ABI, functionName: 'isUsed', args: [p.wire.delegator, id.delegationHash, id.kind, p.redeemer, id.stepNonce] })) === true;
  } catch { return null; }
}

/**
 * Send ONE redemption, at most once in effect: already landed ⇒ no send; failed ⇒ landed? done : the failure, said as
 * "failed before effect" or "outcome unknown". `alreadyRedeemed` results carry no tx hash of ours — the run that landed
 * it holds that, and inventing one would be a claim.
 */
export async function redeemOnce(p: RedemptionProbe, execute: () => Promise<{ txHash: string }>): Promise<{ txHash: string } | { alreadyRedeemed: true; reconciled?: true; effectIdentity: string }> {
  const id = redemptionIdentity(p);
  const identity = id ? `${id.delegationHash}:${id.stepNonce}` : '';
  if ((await redemptionLanded(p)) === true) return { alreadyRedeemed: true, effectIdentity: identity };
  try {
    return await execute();
  } catch (e) {
    const landed = await redemptionLanded(p);
    if (landed === true) return { alreadyRedeemed: true, reconciled: true, effectIdentity: identity };
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`${landed === false ? 'failed before effect' : 'outcome unknown and not reconcilable'}: ${reason}`);
  }
}
