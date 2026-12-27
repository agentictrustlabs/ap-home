// A failed chain read used to surface only as "revocation check unavailable": a throttled endpoint, a timeout and a
// bad URL looked the same (found live 2026-12-15). The read now says why in the log, and still fails.
import { describe, it, expect } from 'vitest';
import { saidOnFailure, CHAIN_BREAKER_COOLDOWN_MS, CHAIN_BREAKER_THRESHOLD } from '@ap-home/shared/authority-observations';

const client = (readContract: () => Promise<unknown>) => ({ getBlock: async () => ({ number: 1n, hash: '0x00' as const }), getCode: async () => '0x' as const, readContract });

describe('a failed chain read says why', () => {
  it('logs the endpoint status and rethrows the same error', async () => {
    const lines: string[] = [];
    const boom = Object.assign(new Error('HTTP request failed.'), { status: 429 });
    const c = saidOnFailure(client(async () => { throw boom; }), 'faithnet-rpc', (l) => lines.push(l));
    await expect(c.readContract({})).rejects.toBe(boom);
    expect(lines).toEqual(['[chain-read] faithnet-rpc readContract failed: HTTP 429 HTTP request failed.']);
  });
  it('a contract revert is an answer, not an endpoint failure: rethrown, not logged', async () => {
    const lines: string[] = [];
    const c = saidOnFailure(client(async () => { throw new Error('The contract function "custodyEpoch" reverted.'); }), 'faithnet-rpc', (l) => lines.push(l));
    await expect(c.readContract({})).rejects.toThrow('reverted');
    expect(lines).toEqual([]);
  });
  it('a successful read passes through untouched', async () => {
    const lines: string[] = [];
    expect(await saidOnFailure(client(async () => 7n), 'faithnet-rpc', (l) => lines.push(l)).readContract({})).toBe(7n);
    expect(lines).toEqual([]);
  });
  it('the one provider pauses briefly, not for half a minute', () => {
    expect(CHAIN_BREAKER_COOLDOWN_MS).toBeLessThanOrEqual(5_000);
    expect(CHAIN_BREAKER_THRESHOLD).toBeGreaterThan(3);
  });
});
