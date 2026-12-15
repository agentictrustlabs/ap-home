import { describe, it, vi, afterEach, expect } from 'vitest';
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CHAIN_ID = '34348';
  process.env.NEXT_PUBLIC_VAULT_SERVER_ID = 'demo-mcp';
});
import {
  APP_NETWORK_SCOPES,
  INTERACTIONS_GRANT_SCOPES,
  personalInteractionScopes,
  INTERACTIONS_APP_SCOPES,
} from '@ap-home/shared';
import { decodeVaultRecordScopeTerms } from '@agenticprimitives/delegation';
import { issueInteractionsDelegation } from './delegation';
import { NetworkConsentError, networkEnrollment, personalNetworkScope } from './network-consent';

const owner = '0x1111111111111111111111111111111111111111';
const other = '0x2222222222222222222222222222222222222222';
const status = {
  owner,
  app: 'saltexchange',
  ok: true,
  eligible: true,
  enabled: false,
  mandateActive: true,
  mode: 'managed',
};
const mock = (data: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(data))
  );
afterEach(() => vi.unstubAllGlobals());

describe('personal network vault permission', () => {
  it('keeps all normal and genesis grant resources unchanged and signs the optional resource only after approval', async () => {
    mock(status);
    const consent = await personalNetworkScope(owner, 'token', 'allow');
    const grant = (network?: typeof consent) =>
      issueInteractionsDelegation(owner, other, 'demo-mcp', async () => '0x12', undefined, network);
    const base = decodeVaultRecordScopeTerms((await grant()).caveats[0]!.terms);
    const approved = decodeVaultRecordScopeTerms((await grant(consent)).caveats[0]!.terms);
    expect(INTERACTIONS_GRANT_SCOPES.flatMap((s) => s.resources)).not.toContain(APP_NETWORK_SCOPES[0]);
    expect(personalInteractionScopes(owner)).toBe(INTERACTIONS_APP_SCOPES);
    expect(base.flatMap((s) => s.resources)).not.toContain(APP_NETWORK_SCOPES[0]);
    expect(approved.slice(0, base.length)).toEqual(base);
    expect(approved.at(-1)).toMatchObject({
      resources: APP_NETWORK_SCOPES,
      ops: ['read', 'write'],
      server: 'demo-mcp',
    });
    expect(() => personalInteractionScopes(other, consent)).toThrow();
  });
  it('cannot add a scope from an app query or use a different account or inactive mandate', async () => {
    mock(status);
    expect(await personalNetworkScope(owner, 'token')).toBeUndefined();
    await expect(personalNetworkScope(other, 'token', 'allow')).rejects.toThrow();
    mock({ ...status, eligible: false });
    await expect(personalNetworkScope(owner, 'token', 'allow')).rejects.toThrow();
    mock({ ...status, app: 'other' });
    await expect(personalNetworkScope(owner, 'token', 'allow')).rejects.toThrow();
    await expect(personalNetworkScope(owner, undefined, 'allow')).rejects.toThrow();
  });
  it('preserves prior approval only on an eligible owner renewal and lets the owner remove it', async () => {
    mock({ ...status, enabled: true });
    expect(await personalNetworkScope(owner, 'token')).toEqual({ owner, app: 'saltexchange' });
    expect(await personalNetworkScope(owner, 'token', 'remove')).toBeUndefined();
    mock({ ...status, eligible: false, enabled: true });
    expect(await personalNetworkScope(owner, 'token')).toBeUndefined();
    expect(await personalNetworkScope(owner, 'token', 'remove')).toBeUndefined();
  });
  it('keeps an existing opt-in during vault renewal only for an eligible owner with an active personal mandate', async () => {
    const stale = { ...status, mode: 'personal', enabled: false, storageApproved: true };
    mock(stale);
    expect(await personalNetworkScope(owner, 'token')).toEqual({ owner, app: 'saltexchange' });
    expect(await personalNetworkScope(owner, 'token', 'remove')).toBeUndefined();
    expect(await personalNetworkScope(other, 'token')).toBeUndefined();
    for (const invalid of [
      { eligible: false }, { mandateActive: false }, { storageApproved: 'true' }, { mode: 'managed' },
    ]) {
      mock({ ...stale, ...invalid });
      expect(await personalNetworkScope(owner, 'token')).toBeUndefined();
    }
  });
});

import { hashTypedData } from 'viem';
import { mandateData, mandateLifetime, challengeLifetime, networkHost } from '@ap-home/shared/network-mandate';
import { verifiedDigest, updateNetworkMandate } from './network-consent';

it('rebuilds the owner digest, rejects changed grants and never asks a signer to sign a mismatched payload', async () => {
  const now = Date.now();
  const endpoint = networkHost + '/network/peer';
  const mandate = {
    owner: owner as `0x${string}`,
    endpoint,
    keyId: crypto.randomUUID(),
    publicKey: 'b'.repeat(43),
    validFrom: now,
    expiresAt: now + mandateLifetime,
    publicClaims: [],
  };
  const challenge = {
    mandate,
    endpoint,
    digest: hashTypedData(mandateData(34348, mandate)),
    validUntil: mandate.expiresAt,
    expiresAt: now + challengeLifetime,
  };
  expect(verifiedDigest(owner, challenge)).toEqual(challenge.digest);
  expect(() => verifiedDigest(other, challenge)).toThrow();
  expect(() => verifiedDigest(owner, challenge, now + challengeLifetime)).toThrow();
  const sign = vi.fn(async () => '0x1234' as const);
  for (const m of [
    { ...mandate, keyId: 'bad' },
    { ...mandate, publicKey: 'c'.repeat(43) },
    { ...mandate, endpoint: 'https://example.org/network/peer' },
    { ...mandate, expiresAt: now + mandateLifetime + 1 },
    { ...mandate, publicClaims: ['0x00' as const] },
  ]) {
    await expect(
      updateNetworkMandate(
        owner,
        'token',
        {
          ...status,
          owner,
          app: 'saltexchange',
          mode: 'personal',
          mandateActive: false,
          challenge: { ...challenge, mandate: m },
        },
        sign
      )
    ).rejects.toThrow();
  }
  expect(sign).not.toHaveBeenCalled();
  mock({ ...status, mode: 'personal', mandateActive: false, challenge });
  await expect(personalNetworkScope(owner, 'token', 'allow')).rejects.toThrow();
});

describe('owner-only approval checks', () => {
  it.each([
    [401, 'sign-in has expired'],
    [403, 'declined the access check'],
    [503, 'temporarily unavailable'],
  ] as const)('gives a safe recovery message for HTTP %s and rechecks without writing', async (code, message) => {
    const check = vi.fn()
      .mockResolvedValueOnce(new Response('private upstream detail', { status: code }))
      .mockResolvedValueOnce(Response.json(status));
    vi.stubGlobal('fetch', check);
    const error = await networkEnrollment(owner, 'token').catch((err) => err);
    expect(error).toBeInstanceOf(NetworkConsentError);
    expect(error.message).toContain(message);
    expect(error.message).not.toContain('private upstream detail');
    await expect(networkEnrollment(owner, 'token')).resolves.toMatchObject(status);
    expect(check).toHaveBeenCalledTimes(2);
    for (const [url, options] of check.mock.calls) {
      expect(url).toBe('/a2a/presence/network-consent?app=saltexchange');
      expect(options.method ?? 'GET').toBe('GET');
      expect(options.cache).toBe('no-store');
    }
  });
});
