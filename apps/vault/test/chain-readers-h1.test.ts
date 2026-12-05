// aims-w2 H1 (spec 450 §4.2) — the vault's chain reads are the estate's chain-state reader + observation cache, and
// nothing the product keeps. Real: `vaultChainReaders` (the readers `baseConfig` hands the MCP verifier), the shared
// `estateAuthority` factory, chain-state's reader + cache, chain-state-viem's provider. The only stand-in is the chain
// client's three reads.
import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { estateAuthority } from '@ap-home/shared/authority-observations';
import { vaultChainReaders } from '../src/index';

const DM = '0x00000000000000000000000000000000000000d1' as Address;
const USV = '0x00000000000000000000000000000000000000d2' as Address;
const SIGNER = '0x00000000000000000000000000000000000000a1' as Address;
const DIGEST = `0x${'ab'.repeat(32)}` as Hex;
const env = { CHAIN_ID: '34348', DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: USV, ESTATE_ID: 'test' };

function chain(recheckEachUse = false) {
  const state = { epoch: 1n, valid: true, revoked: false, block: 1000n, sigReads: 0, now: Date.now() };
  const client = {
    async getBlock() { return { number: state.block, hash: `0x${state.block.toString(16).padStart(64, 'b')}` as Hex }; },
    async getCode() { return '0x6080604052' as Hex; },
    async readContract(a: unknown) {
      const { functionName } = a as { functionName: string };
      if (functionName === 'isValidSig') { state.sigReads++; return state.valid; }
      if (functionName === 'isRevoked') return state.revoked;
      if (functionName === 'custodyEpoch') return state.epoch;
      if (functionName === 'hasAcceptedSessionDelegation') return true;
      throw new Error(functionName);
    },
  };
  return { state, readers: vaultChainReaders(estateAuthority(env, { client, now: () => state.now })!, recheckEachUse) };
}

describe('H1 — the vault reads through the estate observation cache', () => {
  it('a signature answer names a real block from the estate provider (no zero-evidence "remembered" stub)', async () => {
    const { readers } = chain();
    const r = await readers.chainSignatureReader.verifySmartAgentSignature({ signer: SIGNER, digest: DIGEST, signature: '0x01' });
    expect(r.valid).toBe(true);
    const ev = r.evidence as unknown as { blockNumber: bigint; blockHash: string; source: string };
    expect(ev.blockNumber).toBe(1000n);
    expect(ev.blockHash).not.toMatch(/^0x0+$/);
    expect(ev.source).toBe('test-rpc');
  });

  it('a held verdict does not survive a custody rotation: once the epoch moves, the chain is asked again and refuses', async () => {
    const { state, readers } = chain();
    const ask = () => readers.chainSignatureReader.verifySmartAgentSignature({ signer: SIGNER, digest: DIGEST, signature: '0x01' });
    expect((await ask()).valid).toBe(true);
    const first = state.sigReads;
    state.now += 1_000;
    expect((await ask()).valid).toBe(true); // within the policy: the verdict is served (derived), no new signature read
    expect(state.sigReads).toBe(first);
    // The custodian who signed is retired: a rotation bumps the custody epoch and the signature no longer verifies.
    state.epoch = 2n; state.valid = false; state.block = 1001n;
    state.now += 13_000; // past the private-read epoch bound (12 s)
    expect((await ask()).valid).toBe(false);
    expect(state.sigReads).toBeGreaterThan(first);
  });

  it('NEGATIVE TWIN: without a rotation, the same verdict is still not held past the policy ceiling (5 min)', async () => {
    const { state, readers } = chain();
    const ask = () => readers.chainSignatureReader.verifySmartAgentSignature({ signer: SIGNER, digest: DIGEST, signature: '0x01' });
    await ask();
    const first = state.sigReads;
    state.now += 5 * 60_000 + 1_000;
    await ask();
    expect(state.sigReads).toBeGreaterThan(first);
  });

  it('revocation passes through the reader: revoked on chain is revoked', async () => {
    const { state, readers } = chain();
    state.revoked = true;
    expect((await readers.chainRevocationReader.isDelegationRevoked(DIGEST)).revoked).toBe(true);
  });
  it('rechecks a warm Faithnet grant against the next block before serving another read', async () => {
    const { state, readers } = chain(true);
    const before = await readers.chainRevocationReader.isDelegationRevoked(DIGEST);
    expect(before.revoked).toBe(false);
    state.block += 1n;
    state.revoked = true;
    const after = await readers.chainRevocationReader.isDelegationRevoked(DIGEST);
    expect(after.revoked).toBe(true);
    expect(after.evidence.blockNumber).toBeGreaterThan(before.evidence.blockNumber);
  });

});
