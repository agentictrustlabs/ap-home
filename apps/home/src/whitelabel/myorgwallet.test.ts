import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('allows MyOrgWallet to sign in and onboard at its registered FaithNet callback', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me');
  const { getClient } = await import('../lib/oidc-clients');
  const wallet = getClient('myorgwallet');
  expect(wallet?.redirect_uris).toEqual(['http://localhost:4173/']);
  expect(wallet?.allowed_delegation_templates).toEqual(['site-login', 'org-create']);
  expect(wallet?.home_api_bearer).toEqual(['governing-organizations']);
  expect(wallet?.delegate).toMatch(/^0x[0-9a-fA-F]{40}$/);
});

it('keeps MyOrgWallet scoped to FaithNet', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'impact-agent.me');
  const { getClient } = await import('../lib/oidc-clients');
  expect(getClient('myorgwallet')).toBeNull();
});
