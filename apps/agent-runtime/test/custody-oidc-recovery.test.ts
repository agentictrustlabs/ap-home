// Synthetic controls for both supported generations. No RPC or provider is contacted.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address } from '@agenticprimitives/types';
import { oidcAccount, oidcSubjectKey, recoveredSessionCurrent, recoveryManifest } from '../src/custody-oidc-recovery.js';

const chain = vi.hoisted(() => ({ getChainId: vi.fn(), getBlockNumber: vi.fn(), request: vi.fn(), readContract: vi.fn() }));
vi.mock('viem', async original => ({ ...await original<typeof import('viem')>(), createPublicClient: () => chain }));

const addr = (digit: string): Address => `0x${digit.repeat(40)}`;
const account = addr('1'), original = addr('2'), replacement = addr('3'), factory = addr('4');
const person = { iss: 'https://issuer.invalid', sub: 'synthetic' };
const key = await oidcSubjectKey({ CHAIN_ID: '31337', AGENT_ACCOUNT_FACTORY: factory }, person.iss, person.sub);
const row = { digest: key.slice(-64), account, original, replacement, rotation: 0, epoch: '2' };
const cutoff = Math.floor(Date.now() / 1000) - 60;
const file = { version: 1, chainId: 31337, factory, generation: 4, sessionsAfter: cutoff, entries: [row] };
const env = { ESTATE_STAGE: 'production', CHAIN_ID: '31337', CONTRACTS_GENERATION: '4', AGENT_ACCOUNT_FACTORY: factory,
  RPC_URL: 'https://rpc.invalid', SUBJECT_SA_MAP: { get: vi.fn(), put: vi.fn() }, OIDC_RECOVERY_APPROVALS: JSON.stringify(file) };
const predict = vi.fn(async (signer: Address) => signer === original ? account : addr('5'));
const session = { issuedAt: cutoff + 1, sessionSub: 'eip155:31337:' + account };
const check = () => oidcAccount(env, person, 0, replacement, predict, 'session', session);

describe('reviewed recovery of an existing OIDC account', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    env.SUBJECT_SA_MAP.get.mockResolvedValue(account);
    chain.getChainId.mockResolvedValue(31337);
    chain.getBlockNumber.mockResolvedValue(19n);
    chain.request.mockResolvedValue('0x6000');
    chain.readContract.mockImplementation(async ({ functionName, args }) =>
      functionName === 'custodyEpoch' ? 2n : args[0] === replacement);
  });

  it.each([4, 5])('checks generation %i at a single block and never writes an identity', async generation => {
    const active = { ...env, CONTRACTS_GENERATION: String(generation), OIDC_RECOVERY_APPROVALS: JSON.stringify({ ...file, generation }) };
    expect(await oidcAccount(active, person, 0, replacement, predict, 'resolve')).toBe(account);
    expect(predict).toHaveBeenCalledWith(original);
    expect(env.SUBJECT_SA_MAP.get).toHaveBeenCalledWith(key);
    expect(env.SUBJECT_SA_MAP.put).not.toHaveBeenCalled();
    expect(chain.readContract.mock.calls.every(([call]) => call.blockNumber === 19n && call.address === account)).toBe(true);
    expect(await recoveredSessionCurrent(active, session.sessionSub, session.issuedAt, person, 0)).toBe(true);
  });

  it('fails closed on ambiguous roles, scope errors, incomplete records and unexpected fields', () => {
    for (const patch of [{ entries: [] }, { entries: [row, row] }, { entries: [row, { ...row, digest: 'a'.repeat(64) }] },
      { entries: [{ ...row, replacement: original }] }, { entries: [{ ...row, original: account }] },
      { entries: [{ ...row, epoch: '0' }] }, { entries: [{ ...row, sub: 'unexpected' }] },
      { entries: [{ ...row, digest: 'bad' }] }, { sessionsAfter: cutoff + 3600 },
      { generation: 3 }, { generation: 5 }, { chainId: 1 }, { factory: addr('9') }]) {
      expect(() => recoveryManifest({ ...env, OIDC_RECOVERY_APPROVALS: JSON.stringify({ ...file, ...patch }) })).toThrow();
    }
    expect(() => recoveryManifest({ ...env, OIDC_RECOVERY_APPROVALS: '' })).toThrow();
  });

  it('refuses stale sessions, bootstrap, ancillary recovery, wrong rotation, wrong account and former signer', async () => {
    expect(await recoveredSessionCurrent(env, session.sessionSub, cutoff, person, 0)).toBe(false);
    expect(await recoveredSessionCurrent(env, session.sessionSub, session.issuedAt, person, 1)).toBe(false);
    expect(await recoveredSessionCurrent(env, session.sessionSub, session.issuedAt, { ...person, sub:'other' })).toBe(false);
    for (const purpose of ['bootstrap', 'ancillary'] as const) {
      await expect(oidcAccount(env, person, 0, replacement, predict, purpose, session)).rejects.toThrow();
    }
    await expect(oidcAccount(env, person, 1, replacement, predict, 'resolve')).rejects.toThrow();
    await expect(oidcAccount(env, person, 0, original, predict, 'resolve')).rejects.toThrow();
    await expect(oidcAccount(env, person, 0, replacement, async () => addr('9'), 'resolve')).rejects.toThrow();
    await expect(oidcAccount(env, person, 0, replacement, predict, 'session', { ...session, issuedAt:cutoff })).rejects.toThrow();
    expect(env.SUBJECT_SA_MAP.put).not.toHaveBeenCalled();
  });

  it('does not cache custody or treat failed reads as retirement', async () => {
    expect(await check()).toBe(account);
    for (const [port, result] of [[chain.getChainId, 1], [chain.request, undefined], [chain.request, '0x'],
      [env.SUBJECT_SA_MAP.get, null], [env.SUBJECT_SA_MAP.get, addr('9')], [chain.readContract, false]] as const) {
      port.mockResolvedValueOnce(result);
      await expect(check()).rejects.toThrow();
    }
    chain.readContract.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('private-marker'));
    await expect(check()).rejects.toThrow('OIDC account control unavailable');
    chain.readContract.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    await expect(check()).rejects.toThrow();
    chain.readContract.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(3n);
    await expect(check()).rejects.toThrow();
    expect(env.SUBJECT_SA_MAP.put).not.toHaveBeenCalled();
  });
});
