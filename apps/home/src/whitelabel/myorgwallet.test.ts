import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('allows MyOrgWallet to sign in and onboard at its registered FaithNet callback', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me');
  const { getClient } = await import('../lib/oidc-clients');
  const wallet = getClient('myorgwallet');
  expect(wallet?.redirect_uris).toEqual(['https://myorgwallet.com/', 'https://myorgwallet.faithnet.ai/', 'http://localhost:4173/']);
  expect(wallet?.allowed_delegation_templates).toEqual(['site-login', 'org-create', 'workspace-create', 'service-agent-wire', 'peer-session']);
  expect(wallet?.home_api_bearer).toEqual(['governing-organizations', 'myorgwallet-admin', 'linkedin-badge', 'account-badge']);
  expect(wallet?.serviceAgentConfig?.a2aBase).toBe('https://myorgwallet-a2a.faithnet.ai');
  expect(wallet?.delegate).toMatch(/^0x[0-9a-fA-F]{40}$/);
});

it('keeps MyOrgWallet scoped to FaithNet', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'impact-agent.me');
  const { getClient } = await import('../lib/oidc-clients');
  expect(getClient('myorgwallet')).toBeNull();
});
