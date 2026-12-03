/**
 * AT MOST ONCE IN EFFECT, for every harness redemption that is not a payment (review B-2): `treasury.fund`,
 * `treasury.primary.declare`, the revokes. The digest-binding enforcer records each step's single-use nonce per redeemer
 * (`DigestBindingEnforcer.isUsed`, read live on faithnet's 0x67A707Ee… — it answers); read it before sending (a re-planned
 * fund that already landed mints nothing) and after a failure (landed ⇒ done; not landed ⇒ "failed before effect").
 */
import { describe, it, expect } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { DIGEST_BINDING_KIND, encodeDigestBindingArgs, encodeDigestBindingTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { redeemOnce, redemptionIdentity, type RedemptionProbe } from '../src/redemption-reconcile.js';
import { fundInvoker } from '../src/harness-run.js';

const DB = '0x67a707eeaf1bcf0d529ee66e648fd15dee8bb69e' as Address; // faithnet's DigestBindingEnforcer (wrangler.toml)
const DM = '0x3bbeccc7a52e1ce04a3bf7e7404d3bcbf566c490' as Address;
const HARNESS = '0x4d4e08989f779226a7cbde5afc5e6fc0b43e2069' as Address;
const ALICE = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3' as Address;
const KIND = DIGEST_BINDING_KIND.intent as Hex;
const DIGEST = keccak256(toBytes('the intent'));
const STEP_NONCE = keccak256(toBytes(`${DIGEST}:s0`));
const terms = encodeDigestBindingTerms('intent', DIGEST); // the terms a real mandate signs
void encodeAbiParameters;
const wire: Delegation = { delegator: ALICE, delegate: HARNESS, authority: ROOT_AUTHORITY, caveats: [{ enforcer: DB, terms, args: '0x' }], salt: 7n, signature: '0x01' } as Delegation;
const redeemed = [{ enforcer: DB, terms, args: encodeDigestBindingArgs(DIGEST, { generation: 2, stepNonce: STEP_NONCE }) }];

function probe(isUsed: (args: readonly unknown[]) => boolean | Promise<boolean>, caveats = redeemed): RedemptionProbe & { reads: Array<readonly unknown[]> } {
  const reads: Array<readonly unknown[]> = [];
  return { reads, readContract: async (a) => { reads.push(a.args); return isUsed(a.args); }, digestBinding: DB, delegationManager: DM, chainId: 34348, wire, caveats, redeemer: HARNESS };
}

describe('the step’s identity at the enforcer', () => {
  it('is (delegationHash, kind from the signed terms, stepNonce from the redeemed args) — read for the REDEEMER', async () => {
    const p = probe(() => true);
    await redeemOnce(p, async () => { throw new Error('must not send'); });
    expect(p.reads[0]).toEqual([ALICE, hashDelegation(wire, 34348, DM), KIND, HARNESS, STEP_NONCE]);
  });
  it('a generation-1 binding (no step nonce) has none — nothing to read', () => {
    expect(redemptionIdentity({ ...probe(() => true), caveats: [{ enforcer: DB, terms, args: encodeDigestBindingArgs(DIGEST, { generation: 1 } as never) }] })).toBeNull();
  });
});

describe('redeemOnce', () => {
  it('already on chain ⇒ NOT sent again (a re-planned fund mints nothing)', async () => {
    let sends = 0;
    const out = await redeemOnce(probe(() => true), async () => { sends++; return { txHash: '0x1' }; });
    expect(sends).toBe(0);
    expect(out).toMatchObject({ alreadyRedeemed: true });
  });
  it('a send that failed (superseded / uncertain) but LANDED ⇒ done, reconciled — never reported failed', async () => {
    let n = 0;
    const out = await redeemOnce(probe(() => n++ > 0), async () => { throw new Error('effect uncertain: …'); });
    expect(out).toMatchObject({ alreadyRedeemed: true, reconciled: true });
  });
  it('a send that failed and did NOT land ⇒ "failed before effect"', async () => {
    await expect(redeemOnce(probe(() => false), async () => { throw new Error('the redemption did not run: …'); })).rejects.toThrow(/^failed before effect: the redemption did not run/);
  });
  it('an unreadable enforcer ⇒ "outcome unknown" — unknown never becomes a second effect', async () => {
    await expect(redeemOnce(probe(() => { throw new Error('rpc'); }), async () => { throw new Error('boom'); })).rejects.toThrow(/^outcome unknown and not reconcilable: boom/);
  });
  it('a normal send returns its hash', async () => {
    expect(await redeemOnce(probe(() => false), async () => ({ txHash: '0xabc' }))).toEqual({ txHash: '0xabc' });
  });
});

describe('treasury.fund goes through it', () => {
  const env = { HARNESS_AGENT_SA: HARNESS, DELEGATION_MANAGER: DM, CHAIN_ID: '34348', DIGEST_BINDING_ENFORCER: DB, MOCK_USDC: '0xae86be64faec447e58de215787e400daddd0fc89', CONTRACTS_GENERATION: '4' } as never;
  const ctx = { intent: { id: 'i' }, step: { id: 's0', toolId: 'treasury.fund', args: {} }, index: 0 } as never;
  const args = { treasury: '0x3d1f1efe96b27957edf95100a90ec482ca6063d9', funder: ALICE, amount: '1000000' };
  it('a fund whose step already landed mints nothing and says so', async () => {
    let sends = 0;
    const deps = { readContract: async () => true, executeAsServiceSa: async () => { sends++; return { txHash: '0x1' as Hex }; } } as never;
    const out = await fundInvoker(deps, env, { wire, ref: 'r' } as never)('treasury.fund', args, ctx) as Record<string, unknown>;
    expect(sends).toBe(0);
    expect(out.alreadyRedeemed).toBe(true);
    expect(out.txHash).toBeUndefined();
  });
  it('a fund whose send was superseded and did not land fails "before effect" — the step is a failure, not done', async () => {
    const deps = { readContract: async () => false, executeAsServiceSa: async () => { throw new Error('the redemption did not run: another operation of this agent used the same nonce'); } } as never;
    await expect(fundInvoker(deps, env, { wire, ref: 'r' } as never)('treasury.fund', args, ctx)).rejects.toThrow(/^failed before effect/);
  });
  void encodeFunctionData;
});
