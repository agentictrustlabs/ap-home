import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('registers the PaceMesh race site for sign-in on Faithnet', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me');
  const { getClient } = await import('../lib/oidc-clients');
  const client = getClient('pacemesh');
  expect(client?.redirect_uris).toEqual(['https://pacemesh.faithnet.io/auth/callback']);
  expect(client?.allowed_scopes).toEqual(['openid', 'agent']);
  expect(client?.allowed_delegation_templates).toEqual(['site-login']);
  expect(client?.home_api_bearer).toBeUndefined();
});

it('leaves PaceMesh out of other estates', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'impact-agent.me');
  const { getClient } = await import('../lib/oidc-clients');
  expect(getClient('pacemesh')).toBeNull();
});
