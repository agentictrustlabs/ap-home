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

function chain() {
  const state = { epoch: 1n, valid: true, revoked: false, available: true, block: 1000n, sigReads: 0, now: Date.now() };
  const client = {
    async getBlock() { if (!state.available) throw new Error('offline'); return { number: state.block, hash: `0x${state.block.toString(16).padStart(64, 'b')}` as Hex }; },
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
  return { state, readers: vaultChainReaders(estateAuthority(env, { client, now: () => state.now })!) };
}

describe('H1 — the vault requires fresh estate authority', () => {
  it('a signature answer names a real block from the estate provider (no zero-evidence "remembered" stub)', async () => {
    const { readers } = chain();
    const r = await readers.chainSignatureReader.verifySmartAgentSignature({ signer: SIGNER, digest: DIGEST, signature: '0x01' });
    expect(r.valid).toBe(true);
    const ev = r.evidence as unknown as { blockNumber: bigint; blockHash: string; source: string };
    expect(ev.blockNumber).toBe(1000n);
    expect(ev.blockHash).not.toMatch(/^0x0+$/);
    expect(ev.source).toBe('test-rpc');
  });

  it('a retired signature fails on the first request after recovery, including with warm caches', async () => {
    const { state, readers } = chain();
    const ask = () => readers.chainSignatureReader.verifySmartAgentSignature({ signer: SIGNER, digest: DIGEST, signature: '0x01' });
    expect((await ask()).valid).toBe(true);
    const first = state.sigReads;
    state.epoch = 2n; state.valid = false; state.block = 1001n;
    const retired = await ask();
    expect(retired.valid).toBe(false);
    expect(retired.evidence).toMatchObject({ blockNumber: 1001n, custodyEpoch: 2n, derivation: 'chain' });
    expect(state.sigReads).toBeGreaterThan(first);
  });

  it('an unavailable chain cannot reuse the last successful signature', async () => {
    const { state, readers } = chain();
    const ask = () => readers.chainSignatureReader.verifySmartAgentSignature({ signer: SIGNER, digest: DIGEST, signature: '0x01' });
    expect((await ask()).valid).toBe(true);
    state.available = false;
    expect((await ask()).valid).toBe(false);
  });

  it('revocation overrides a just-observed live grant and stays denied', async () => {
    const { state, readers } = chain();
    const ask = async () => (await readers.chainRevocationReader.isDelegationRevoked(DIGEST)).revoked;
    expect(await ask()).toBe(false);
    state.revoked = true;
    expect(await ask()).toBe(true);
    state.available = false;
    expect(await ask()).toBe(true);
  });
});
