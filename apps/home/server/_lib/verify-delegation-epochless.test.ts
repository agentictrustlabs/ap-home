// W2 DEPLOY, DEFECT 1, in the HOME — `verifyDelegation` (sign-in tokens, grants, invitations, related-orgs) reads the
// delegator's custody epoch through the same estate reader as the vault, so it refused the same pre-reset accounts.
//
// REAL: `verifyDelegation`, the shared `estateAuthority`, chain-state + chain-state-viem, viem's transport and error
// classification, `verifyLiveDelegation`. The ONLY stand-in is `fetch`, answering from the READ-ONLY faithnet capture
// (apps/shared/fixtures/faithnet-epochless-accounts.json): a real delegation from each account signed by its real
// custodian, the node's own revert for `custodyEpoch()`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { FAITHNET_EPOCHLESS as CAP, account, replay, type ReplayControl } from '@ap-home/shared/fixtures/recorded-rpc';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';
import type { IncomingDelegation } from './verify-delegation';

const AFFECTED = account('pokersite');
const UNAFFECTED = account('alice.me');
const DEV = { RPC_URL: CAP.rpc, ESTATE_STAGE: 'development', LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' };
const PROD = { RPC_URL: CAP.rpc, ESTATE_STAGE: 'production', LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' };

let rpc: ReplayControl;
let verifyDelegation: typeof import('./verify-delegation').verifyDelegation;
// The Home memoises its estate reader per isolate (breaker state included); each test is a fresh isolate.
beforeEach(async () => {
  vi.resetModules();
  verifyDelegation = (await import('./verify-delegation')).verifyDelegation;
  const r = replay(); rpc = r.control; vi.stubGlobal('fetch', r.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); });

const wire = (a: typeof AFFECTED, signature?: Hex): IncomingDelegation => {
  const d = a.delegation!;
  return { delegator: d.delegator, delegate: d.delegate, authority: d.authority, caveats: d.caveats, salt: d.salt, signature: signature ?? d.signature } as IncomingDelegation;
};

describe('defect 1 — the Home verifies a pre-reset account\'s delegation under the estate\'s declaration', () => {
  it('the Home reads the capture\'s chain and DelegationManager (the recorded digest is the Home\'s digest)', () => {
    expect(CHAIN_ID).toBe(CAP.chainId);
    expect(CONTRACTS.delegationManager.toLowerCase()).toBe(CAP.contracts.DELEGATION_MANAGER.toLowerCase());
  });

  it('accepted on a development Home whose estate declares the allowance', async () => {
    const r = await verifyDelegation(DEV, wire(AFFECTED));
    expect(r).toEqual({ ok: true, digest: AFFECTED.delegation!.hash });
    expect(rpc.misses).toEqual([]);
  });

  it('REFUSED on a production Home (and on one that does not declare the allowance)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await verifyDelegation(PROD, wire(AFFECTED))).ok).toBe(false);
      expect((await verifyDelegation({ RPC_URL: CAP.rpc, ESTATE_STAGE: 'development' }, wire(AFFECTED))).ok).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it('REFUSED when the custodyEpoch() read fails at the transport (never "no epoch")', async () => {
    rpc.fault = 'epoch-call-rate-limited';
    const r = await verifyDelegation(DEV, wire(AFFECTED));
    expect(r.ok).toBe(false);
  });

  it('REFUSED when the signature is not its custodian\'s', async () => {
    const other = account('demo-admin').delegation!.signature; // a real signature, by another account's custodian
    expect((await verifyDelegation(DEV, wire(AFFECTED, other))).ok).toBe(false);
  });

  it('REFUSED when revoked on chain', async () => {
    rpc.revoked.add(AFFECTED.delegation!.hash.toLowerCase());
    expect((await verifyDelegation(DEV, wire(AFFECTED))).ok).toBe(false);
  });

  it('an unaffected (generation-4) account is accepted on development AND production, as before', async () => {
    expect((await verifyDelegation(DEV, wire(UNAFFECTED as typeof AFFECTED))).ok).toBe(true);
    expect((await verifyDelegation(PROD, wire(UNAFFECTED as typeof AFFECTED))).ok).toBe(true);
  });
});
