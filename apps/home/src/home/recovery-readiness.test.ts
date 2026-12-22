import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recoveryReadiness, splitCredentialCounts } from './recovery-readiness';
import { readCredentialSet } from './credentials';

const account = '0x0000000000000000000000000000000000000001';
const read = vi.hoisted(() => vi.fn());
vi.mock('viem', async (original) => ({
  ...await original<typeof import('viem')>(),
  createPublicClient: () => ({ readContract: read }),
}));
vi.mock('../lib/chain', async (original) => {
  const chain = await original<typeof import('../lib/chain')>();
  return { ...chain, CONTRACTS: { ...chain.CONTRACTS, custodyPolicy: '0x0000000000000000000000000000000000000002' } };
});
vi.mock('../profile-store', () => ({ readPersonRecord: async () => null }));
vi.mock('../lib/passkey', () => ({ loadPasskey: () => null }));

function chainCounts(custodians: number, passkeys: number, mode: number | null = 0) {
  read.mockImplementation(async ({ functionName }) => {
    if (functionName === 'custodianCount') return BigInt(custodians);
    if (functionName === 'passkeyCount') return BigInt(passkeys);
    if (functionName === 'custodyMode' && mode !== null) return mode;
    throw new Error('unavailable');
  });
}

describe('Home recovery guidance from the account and custody policy', () => {
  beforeEach(() => { read.mockReset(); });

  it.each([[0, 'passkey'], [1, 'wallet']] as const)('one signer including %i passkeys offers an explicit %s action', async (passkeys, kind) => {
    chainCounts(1, passkeys);
    const set = await readCredentialSet(account);
    expect(set.unlabelled).toEqual({ custodians: 1 - passkeys, passkeys });
    const view = recoveryReadiness(set, ['wallet', 'passkey']);
    expect(view.label).toContain('no spare');
    expect(view.advice).toContain('Keep your original');
    expect(view.enrollment?.href).toBe('/security/sign-in#add-' + kind);
    const page = readFileSync(new URL('../../app/(portal)/security/sign-in/page.tsx', import.meta.url), 'utf8');
    const control = page.split('\n').find(line => line.includes('id="add-' + kind + '"'));
    expect(control).toContain("onClick={() => setAdd({ open: true, kind: '" + kind + "'");
  });

  it.each([0, 1])('keeps a disabled sign-in method out of recovery recommendations for %i passkeys', async (passkeys) => {
    chainCounts(1, passkeys);
    const set = await readCredentialSet(account);
    const view = recoveryReadiness(set, ['google', 'email']);
    expect(view.enrollment).toBeUndefined();
    expect(view.advice).toContain('Keep your original');
    expect(recoveryReadiness(set, []).enrollment).toBeUndefined();
  });

  it.each([0, 1, 2])('two signers including %i passkeys cannot establish independent access', async (passkeys) => {
    chainCounts(2, passkeys);
    const view = recoveryReadiness(await readCredentialSet(account));
    expect(view.label).toContain('unverified');
    expect(view.advice).toContain('same Home address');
  });

  it.each([1, 2, 3])('mode %i alone cannot verify a trustee quorum', async (mode) => {
    chainCounts(1, 0, mode);
    const view = recoveryReadiness(await readCredentialSet(account));
    expect(view.advice).toContain('cannot verify');
    expect(view.enrollment).toBeUndefined();
  });

  it.each([[1, null], [1, 4], [0, 0]] as const)('unknown or empty account, total %i and mode %s', async (total, mode) => {
    chainCounts(total, 0, mode);
    const view = recoveryReadiness(await readCredentialSet(account));
    expect(view.custody).toBe('Unverified');
    expect(view.enrollment).toBeUndefined();
  });

  it('unreadable counts produce no guidance', async () => {
    read.mockRejectedValue(new Error('unavailable'));
    await expect(readCredentialSet(account)).rejects.toThrow('unavailable');
  });

  it.each([[0, 1], [1, -1], [Number.MAX_SAFE_INTEGER + 1, 1], [2, 0.5]])('rejects inconsistent counts %i, %i', (custodians, passkeys) => {
    expect(() => splitCredentialCounts({ custodians, passkeys })).toThrow('Inconsistent');
  });
});
