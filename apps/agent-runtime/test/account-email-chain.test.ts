// ACCOUNT-ONLY EMAIL VERIFIED OVER THE REAL CONTRACTS on a loopback Anvil: the account approves S2 (`approveDigest`), the
// three Workers' routes release one signature, the account anchors, and a verifier that has only public pins and a node
// accepts the credential. Every socket but the node's is refused meanwhile: no request to the issuer is possible.
// Needs Foundry's `anvil` on the path. Without it the suite is reported as skipped, never as passed.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { formatDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import type { AccountEmailCredential } from '../src/account-email/order';
import { anvilHere, localAccountChain, type AccountChain } from './helpers/account-email-chain';
import { accountEmailWorld, member, stranger, tokens, type AccountEmailWorld } from './helpers/account-email-world';
import { guardNetwork, type NetworkGuard } from './helpers/network-guard';

describe.runIf(anvilHere())('account-only Email Verified on a real chain', () => {
  let w: AccountEmailWorld, chain: AccountChain & { rpcUrl: string }, guard: NetworkGuard;
  beforeAll(async () => {
    chain = await localAccountChain();
    guard = guardNetwork(chain.rpcUrl);
    w = await accountEmailWorld(chain);
    vi.stubGlobal('fetch', w.send);
  }, 60_000);
  afterAll(async () => { guard?.restore(); vi.unstubAllGlobals(); await (w ? w.stop() : chain?.stop()); });

  it('is issued under S2, verifies with the chain alone, and stops verifying when suspended or revoked', async () => {
    expect(await w.home('connect', w.code())).toMatchObject({ held: true, standing: 'valid' });
    const { credential, anchorSalt } = w.held.record!, c = credential as AccountEmailCredential, verify = w.verify();
    const d = await verify(c, anchorSalt as Hex, member);
    expect(d.result).toBe('valid');
    expect(Object.values(d.checks).map((x) => x.outcome)).toEqual(Object.values(d.checks).map(() => 'passed'));
    expect((await verify({ ...c, credentialSubject: { ...c.credentialSubject, id: formatDidPkhEip155({ chainId: chain.chainId, address: stranger }) } }, anchorSalt as Hex, stranger)).result).toBe('invalid');
    expect(await w.key().status(c, 'suspend', tokens.status)).toBe('final');
    expect((await verify(c, anchorSalt as Hex, member)).checks.suspension.outcome).toBe('failed');
    expect(await w.key().status(c, 'reinstate', tokens.status)).toBe('final');
    expect((await verify(c, anchorSalt as Hex, member)).result).toBe('valid');
    expect(await w.key().status(c, 'revoke', tokens.status)).toBe('final');
    expect((await verify(c, anchorSalt as Hex, member)).checks.revocation.outcome).toBe('failed');
    // Nothing but the node was asked, by any layer or by the verifier.
    expect(guard.refused).toEqual([]);
    expect(w.outside).toEqual([]);
    expect(guard.allowed).toBeGreaterThan(0);
  }, 60_000);

  it('ends when the account revokes S2 (`revokeDigest`), and the key then signs nothing', async () => {
    await chain.approve(w.s2.standingHash, false);
    const signed = w.state.keySigned;
    // The chain says revoked and the issuer's record did not know: it is noted, and a new code is asked for.
    expect(await w.home('connect', w.code())).toMatchObject({ standing: 'revoked', codeNeeded: true });
    await expect(w.home('connect', w.code())).rejects.toThrow('account_email_layer_refused');
    expect(w.state.keySigned).toBe(signed);
  }, 60_000);
});
