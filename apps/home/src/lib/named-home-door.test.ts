import { afterEach, describe, expect, it, vi } from 'vitest';
import { socialButtonsForNamedHome } from './named-home-door';

const FAITHNET = ['google', 'email'] as const;

describe('a named home door offers only the social ways in this deployment opens', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it.each([
    [undefined, [...FAITHNET]],
    ['google,email,passkey', [...FAITHNET, 'passkey']],
  ] as const)('build setting %s keeps Google and email, with passkeys opt-in', async (setting, expected) => {
    vi.stubEnv('NEXT_PUBLIC_CREDENTIAL_METHODS', setting);
    const { whitelabel } = await import('../whitelabel/config');
    expect(whitelabel.onboarding.credentialMethods).toEqual(expected);
  });

  it('unpublished kind + EOA custodian (the faithnet fallback) → Google only, secondary', () => {
    expect(socialButtonsForNamedHome({ connectionKind: null, hasEoa: true, hasPasskey: false, methods: FAITHNET }))
      .toEqual([{ provider: 'google', primary: false }]);
  });

  it('the fallback grows YouVersion only when the deployment opens it', () => {
    expect(socialButtonsForNamedHome({ connectionKind: undefined, hasEoa: true, hasPasskey: false, methods: ['google', 'youversion', 'email'] }))
      .toEqual([{ provider: 'youversion', primary: false }, { provider: 'google', primary: false }]);
  });

  it('a home whose PUBLISHED kind is youversion keeps its button even where the door is closed to new members', () => {
    expect(socialButtonsForNamedHome({ connectionKind: 'youversion', hasEoa: true, hasPasskey: false, methods: FAITHNET }))
      .toEqual([{ provider: 'youversion', primary: true }]);
  });

  it('a google-custodied home gets Google as primary', () => {
    expect(socialButtonsForNamedHome({ connectionKind: 'google', hasEoa: true, hasPasskey: false, methods: FAITHNET }))
      .toEqual([{ provider: 'google', primary: true }]);
    expect(socialButtonsForNamedHome({ connectionKind: 'google', hasEoa: true, hasPasskey: true, methods: [...FAITHNET, 'passkey'] }))
      .toEqual([{ provider: 'google', primary: true }]);
  });

  it('adding a backup keeps the Google option for an unpublished mixed home on a pilot build', () => {
    expect(socialButtonsForNamedHome({ connectionKind: null, hasEoa: true, hasPasskey: true, methods: [...FAITHNET, 'passkey'] }))
      .toEqual([{ provider: 'google', primary: false }]);
  });

  it('email/phone-custodied and passkey homes get no social fallback', () => {
    expect(socialButtonsForNamedHome({ connectionKind: 'email', hasEoa: true, hasPasskey: false, methods: FAITHNET })).toEqual([]);
    expect(socialButtonsForNamedHome({ connectionKind: null, hasEoa: true, hasPasskey: true, methods: FAITHNET })).toEqual([]);
    expect(socialButtonsForNamedHome({ connectionKind: null, hasEoa: false, hasPasskey: false, methods: FAITHNET })).toEqual([]);
  });
});
