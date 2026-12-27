// Spec 466 L29 — the authority checks run in an object beside the chain. Real: chain-state's reader and cache, the
// estate factory, both sides of the near port. The stand-ins are the chain client's three reads and the binding.
import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { actReadsOf, estateAuthority, privateReadsOf } from '@ap-home/shared/authority-observations';
import { nearAuthorityOf, nearScopeOf, type NearAuthority, type NearAuthorityEnv } from '@ap-home/shared/near-authority';

const A = (n: string) => `0x${n.padStart(40, '0')}` as Address;
const DIGEST = `0x${'ab'.repeat(32)}` as Hex;
const SIGNER = A('a1');
const base = { CHAIN_ID: '34348', DELEGATION_MANAGER: A('d1'), UNIVERSAL_SIGNATURE_VALIDATOR: A('d2'), ESTATE_ID: 'test' };

function world(objectEnv = base) {
  const state = { epoch: 1n, valid: true, revoked: false, questions: 0, down: false, now: Date.now(), code: '0x6080604052' as Hex, asked: [] as { name: string; hint?: string }[] };
  const q = <T,>(v: T) => { state.questions++; if (state.down) throw new Error('unreachable'); return v; };
  const client = {
    async getBlock() { return q({ number: 1000n, hash: `0x${'b1'.repeat(32)}` as Hex }); },
    async getCode() { return q(state.code); },
    async readContract(a: unknown) {
      const f = (a as { functionName: string }).functionName;
      return q(f === 'isValidSig' ? state.valid : f === 'isRevoked' ? state.revoked : f === 'custodyEpoch' ? state.epoch : true);
    },
  };
  const authority = estateAuthority(objectEnv, { client, now: () => state.now })!;
  const object: NearAuthority = nearAuthorityOf(objectEnv, () => authority);
  const env: NearAuthorityEnv = { ...base, AUTHORITY_READS_NEAR: 'wnam', AUTHORITY_READS: {
    idFromName: (name) => name,
    get: (id, o) => { state.asked.push({ name: id as string, hint: o?.locationHint }); return object; },
  } };
  return { state, env, object };
}
const sig = { signer: SIGNER, digest: DIGEST, signature: '0x01' as Hex };

describe('the checks run beside the chain (L29)', () => {
  it('an act is one crossing, answered with the block it rested on, and is never served from what was kept', async () => {
    const { state, env } = world();
    const acts = actReadsOf(env);
    const r = await acts.verifySignature(sig);
    expect([r.valid, r.deployed, r.observation.blockNumber, r.observation.source]).toEqual([true, true, 1000n, 'test-rpc']);
    expect(state.asked).toEqual([{ name: 'authority-1@wnam', hint: 'wnam' }]);
    const first = state.questions;
    await acts.verifySignature(sig);
    expect(state.questions).toBe(first * 2);
  });
  it('a private read keeps the policy: served within it, asked again once the custody epoch may have moved', async () => {
    const { state, env } = world();
    const reads = privateReadsOf(env);
    expect((await reads.verifySignature(sig)).valid).toBe(true);
    const first = state.questions;
    expect((await reads.verifySignature(sig)).valid).toBe(true);
    expect(state.questions).toBe(first);
    state.epoch = 2n; state.valid = false; state.now += 13_000;
    expect((await reads.verifySignature(sig)).valid).toBe(false);
  });
  it('a hijacked wallet (EIP-7702) is still answered by its own key, never by the validator', async () => {
    const { state, env } = world();
    state.code = `0xef0100${'11'.repeat(20)}` as Hex;
    expect((await actReadsOf(env).verifySignature(sig)).valid).toBe(false);
  });
  it('a revoked permission is refused', async () => {
    const { state, env } = world();
    state.revoked = true;
    expect((await actReadsOf(env).isDelegationRevoked(SIGNER, DIGEST)).revoked).toBe(true);
  });
  it('NEGATIVE TWIN: a chain that does not answer, and an object that does not answer, both refuse', async () => {
    const { state, env } = world();
    state.down = true;
    const chain = await actReadsOf(env).isDelegationRevoked(SIGNER, DIGEST);
    expect([chain.revoked, chain.observation.source.startsWith('fail-closed')]).toEqual([true, true]);
    const gone = actReadsOf({ ...env, AUTHORITY_READS: { idFromName: (n) => n, get: () => { throw new Error('gone'); } } } as NearAuthorityEnv);
    const r = await gone.verifySignature(sig);
    expect([r.valid, r.observation.source]).toEqual([false, 'fail-closed:authority-reads-unavailable']);
    expect((await gone.isDelegationRevoked(SIGNER, DIGEST)).revoked).toBe(true);
    expect((await gone.isSessionDelegationAccepted(SIGNER, DIGEST)).accepted).toBe(false);
  });
  it('NEGATIVE TWIN: an object that reads another contract set, validator or allowance is refused, not believed', async () => {
    for (const other of [{ ...base, DELEGATION_MANAGER: A('d9') }, { ...base, UNIVERSAL_SIGNATURE_VALIDATOR: A('d9') }, { ...base, CHAIN_ID: '1' },
      { ...base, ESTATE_STAGE: 'development', LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' }]) {
      const { state, env, object } = world(other);
      expect((await actReadsOf(env).verifySignature(sig)).valid).toBe(false);
      await expect(object.revoked(nearScopeOf(base), DIGEST)).rejects.toThrow('another contract set');
      expect(state.questions).toBe(0);
    }
  });
});
