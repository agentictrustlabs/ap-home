// Exercise the browser's real SDK encoders. Stop at a synthetic build response before any signature.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';
import type { Address, Hex } from '@agenticprimitives/types';

const { readContract } = vi.hoisted(() => ({ readContract: vi.fn() }));
vi.mock('viem', async (original) => ({
  ...await original<typeof import('viem')>(),
  createPublicClient: () => ({ readContract }),
}));
vi.mock('@agenticprimitives/agent-account', async (original) => {
  const sdk = await original<typeof import('@agenticprimitives/agent-account')>();
  return { ...sdk, buildRotationBatch: vi.fn(sdk.buildRotationBatch) };
});
vi.mock('./csrf', () => ({ ensureCsrfToken: async () => 'fixture', csrfHeaders: () => ({}) }));
vi.mock('./lib/home-session', () => ({ sessionField: () => ({}) }));

const address = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const account = address(20);
const kept = address(21);
const old = address(22);
const policy = address(23);
const manager = address(24);
const digest: Hex = `0x${'ab'.repeat(32)}`;
const fields = ['entryPoint', 'agentAccountFactory', 'agentAccountImplementation', 'universalSignatureValidator',
  'delegationManager', 'timestampEnforcer', 'allowedTargetsEnforcer', 'allowedMethodsEnforcer', 'valueEnforcer'];
const deployment = Object.fromEntries(fields.map((key, i) => [key, address(i + 1)]));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  readContract.mockReset();
});

describe.each([4, 5] as const)('browser generation %i', (generation) => {
  it('approves on the account and reaffirms only current, noncanonical authorities', async () => {
    vi.stubEnv('NEXT_PUBLIC_CHAIN_ID', '31337');
    vi.stubEnv('NEXT_PUBLIC_CONTRACTS_JSON', JSON.stringify({
      chainId: 31337, contractsGeneration: generation, custodyPolicy: policy, ...deployment,
    }));
    readContract.mockImplementation(async ({ functionName, args }) => {
      switch (functionName) {
        case 'getInstalledModules': return [policy, kept, old];
        case 'isModuleCurrent': return args[0] !== old;
        case 'delegationManager': return manager;
        case 'isDelegationManagerCurrent': return true;
        default: throw new Error('unexpected RPC');
      }
    });
    const build = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ error: 'stop before signing' }, { status: 403 }));
    vi.stubGlobal('fetch', build);
    const sdk = await import('@agenticprimitives/agent-account');
    const rotation = vi.mocked(sdk.buildRotationBatch);
    rotation.mockClear();
    const client = await import('./connect-client');
    expect(client.buildApproveHashCall(digest, account)).toEqual({
      to: account, value: 0n,
      data: encodeFunctionData({ abi: parseAbi(['function approveDigest(bytes32)']), functionName: 'approveDigest', args: [digest] }),
    });
    expect(client.rotationAvailability()).toEqual({ ok: true });
    const sign = vi.fn(async (): Promise<Hex> => { throw new Error('no signing in this test'); });
    const input = {
      add: { kind: 'custodian', address: address(25) },
      retire: { kind: 'custodian', address: address(26) },
      reapprove: [digest],
    } as const;
    const result = await client.rotateCredential(account, sign, input);
    expect(result).toEqual({ ok: false, error: 'stop before signing' });
    expect(sign).not.toHaveBeenCalled();
    expect(rotation).toHaveBeenCalledWith({
      scheme: { generation, account }, ...input, reaffirmModules: [kept], reaffirmDelegationManager: true,
    });
    expect(build).toHaveBeenCalledTimes(1);
    const [target, request] = build.mock.calls[0]!;
    expect(target).toBe('/a2a/account/build-call-userop');
    const batch = rotation.mock.results[0]!.value;
    expect(batch).toHaveLength(5);
    expect(JSON.parse(String(request.body))).toEqual({ sender: account, callData: sdk.buildExecuteBatchCallData(batch) });
    expect(readContract.mock.calls.map(([read]) => read.functionName)).toEqual([
      'getInstalledModules', 'isModuleCurrent', 'isModuleCurrent', 'delegationManager', 'isDelegationManagerCurrent',
    ]);
  });
});
