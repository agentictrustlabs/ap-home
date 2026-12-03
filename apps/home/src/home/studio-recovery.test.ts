import { afterEach, expect, it, vi } from 'vitest';
import { createOrganization } from './onboarding';

const person = '0x1111111111111111111111111111111111111111';
const org = '0x2222222222222222222222222222222222222222';
const options = { purpose: 'wanderwell-studio-recovery', requestedBy: 'wanderwell-studio' };
afterEach(() => vi.unstubAllGlobals());

it('requires an explicit distinct agent and a custodian session before beginning recovery', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const opts of [options, { ...options, existingOrg: person }, { ...options, existingOrg: org, signAsOrg: false }] as const) {
    const result = await createOrganization({ address: person, name: 'owner.me' }, 'example.org', person, 'passkey', { token: 'session' }, opts);
    expect(result.ok).toBe(false);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('stops before any signing or purchase when the registered name resolves to another agent', async () => {
  const fetch = vi.fn(async () => Response.json({ exists: true, deployed: true, name: 'example.org', agent: person }));
  vi.stubGlobal('fetch', fetch);
  const result = await createOrganization({ address: person, name: 'owner.me' }, 'example.org', person, 'passkey', { token: 'session' }, { ...options, existingOrg: org });
  expect(result).toEqual({ ok: false, error: 'Home could not confirm this registered name and organization address.' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('/connect/name-info?name=example.org', expect.anything());
});
