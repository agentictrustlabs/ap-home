import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTRACTS as FAITHCHAIN } from '@agenticprimitives/contracts/deployments/faithchain';
import { CONTRACTS as HOPECHAIN } from '@agenticprimitives/contracts/deployments/hopechain';

const synthetic = '0x' + '2'.repeat(40);
const addresses = Object.fromEntries([
  'entryPoint', 'agentAccountFactory', 'agentAccountImplementation', 'universalSignatureValidator',
  'delegationManager', 'timestampEnforcer', 'allowedTargetsEnforcer', 'allowedMethodsEnforcer', 'valueEnforcer',
].map((key, i) => [key, '0x' + String(i + 1).repeat(40)]));
const load = (id: string | undefined, manifest?: unknown) => {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_CHAIN_ID', id);
  vi.stubEnv('NEXT_PUBLIC_CONTRACTS_JSON', JSON.stringify(manifest));
  return import('./chain');
};
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('Home deployment selection', () => {
  it.each([FAITHCHAIN, HOPECHAIN])('keeps the pinned generation 4 contracts on $chainId', async (pinned) => {
    const { CONTRACTS, CONTRACTS_GENERATION, CHAIN_ID, DEPLOYMENT_EPOCH } = await load(String(pinned.chainId));
    expect(CHAIN_ID).toBe(pinned.chainId);
    expect(CONTRACTS_GENERATION).toBe(4);
    expect(DEPLOYMENT_EPOCH).toBe(pinned.deploymentEpoch);
    expect(CONTRACTS.digestBindingEnforcer).toMatch(/^0x[0-9a-fA-F]{40}$/);
    for (const [k, v] of Object.entries(pinned)) {
      if (k in CONTRACTS) expect(CONTRACTS[k as keyof typeof CONTRACTS]).toBe(v);
    }
  });

  it('shows the selected chain in account examples and omits unconfigured explorer links', async () => {
    vi.stubEnv('NEXT_PUBLIC_EXPLORER_ADDRESS_BASE', undefined);
    await load('34349');
    const { EDITABLE_PROPS } = await import('./name-properties');
    const { ExplorerLink } = await import('../components/shared/ExplorerLink');
    expect(EDITABLE_PROPS.find(({ key }) => key === 'nativeId')?.hint).toContain('eip155:34349:');
    expect(ExplorerLink({ address: synthetic })).toBeNull();
  });

  it('preserves omitted contracts on a declared development overlay and refreshes the authority epoch', async () => {
    const override = { chainId: 34348, contractsGeneration: 4, agentAccountFactory: synthetic };
    const chain = await load('34348', override);
    expect(chain.CONTRACTS.digestBindingEnforcer).toBe(FAITHCHAIN.digestBindingEnforcer);
    expect(chain.CONTRACTS.agentAccountFactory).toBe(synthetic);
    expect(chain.DEPLOYMENT_EPOCH).not.toBe(FAITHCHAIN.deploymentEpoch);
    await expect(load('34348', { ...override, deploymentEpoch: FAITHCHAIN.deploymentEpoch })).rejects.toThrow(/deploymentEpoch/);
  });

  it.each([[1, 5], [34348, 5], [31337, 4], [31337, 5]])('selects chain %i generation %i from a full manifest alone', async (chainId, contractsGeneration) => {
    vi.stubEnv('NEXT_PUBLIC_RPC_URL', 'https://rpc.example.test');
    vi.stubEnv('NEXT_PUBLIC_CHAIN_NAME', 'Test network');
    vi.stubEnv('NEXT_PUBLIC_EXPLORER_ADDRESS_BASE', 'https://explorer.example.test/address/');
    const chain = await load(undefined, { chainId, contractsGeneration, ...addresses });
    expect(chain.CHAIN_ID).toBe(chainId);
    expect(chain.CHAIN.id).toBe(chainId);
    expect(chain.CHAIN.name).toBe('Test network');
    expect(chain.CHAIN.rpcUrls.default.http).toEqual(['https://rpc.example.test']);
    expect(chain.EXPLORER).toBe('https://explorer.example.test/address/');
    expect(chain.CONTRACTS_GENERATION).toBe(contractsGeneration);
    expect(chain.CONTRACTS.agentAccountFactory).toBe(addresses.agentAccountFactory);
    expect(chain.CONTRACTS.digestBindingEnforcer).toBe('0x' + '0'.repeat(40));
    expect(chain.PERMISSIONLESS_SUBREGISTRIES).toEqual({});
  });

  it.each([undefined, null, 1, 2, 3, 6, '4', '5', true])('rejects generation %j even on a pinned chain', async (contractsGeneration) => {
    await expect(load('34348', { chainId: 34348, contractsGeneration })).rejects.toThrow(/contractsGeneration/);
  });

  it('refuses retired, mismatched, absent and undeclared deployments', async () => {
    await expect(load(undefined)).rejects.toThrow(/unset/);
    await expect(load('84532', { chainId: 84532, contractsGeneration: 5, ...addresses })).rejects.toThrow(/Retired/);
    await expect(load('34348', { chainId: 34349, contractsGeneration: 4 })).rejects.toThrow(/differs/);
    await expect(load('34348', { contractsGeneration: 4 })).rejects.toThrow(/chainId/);
    await expect(load('34348', { chainId: '34348', contractsGeneration: 4 })).rejects.toThrow(/chainId/);
    await expect(load('1')).rejects.toThrow(/NEXT_PUBLIC_CONTRACTS_JSON/);
    await expect(load('1', { chainId: 1, contractsGeneration: 4, ...addresses })).rejects.toThrow(/contractsGeneration/);
    await expect(load('34348', { chainId: 34348, contractsGeneration: 5 })).rejects.toThrow(/entryPoint/);
    await expect(load('34348', [])).rejects.toThrow(/object/);
    await expect(load('1e3')).rejects.toThrow(/positive integer/);
  });

  it.each([
    { agentAccountFactory: null }, { delegationManager: '0x' + '0'.repeat(40) },
    { timestampEnforcer: 'bad' }, { pricedSubregistries: [] },
    { permissionlessSubregistries: { me: 'bad' } }, { namingFeeTreasury: 'bad' },
  ])('refuses invalid overrides %j', async (overrides) => {
    await expect(load('34348', { chainId: 34348, contractsGeneration: 4, ...overrides })).rejects.toThrow(/Invalid deployment/);
  });
});
