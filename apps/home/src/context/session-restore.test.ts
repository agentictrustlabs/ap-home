import { describe, expect, it, vi } from 'vitest';

import { restoreSavedSession, shouldRestoreFromUrl } from './session-restore';

const SITE =
  'https://www.impact-agent.me/?client_id=gather-app&redirect_uri=https%3A%2F%2Fgather27-web.richardpedersen3.workers.dev%2F&delegate=0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0&code_challenge=x&delegation_template=site-login';
const ORG =
  'https://www.impact-agent.me/?client_id=gather-app&redirect_uri=https%3A%2F%2Fgather27-web.richardpedersen3.workers.dev%2F&delegate=0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0&code_challenge=x&delegation_template=org-create';

describe('shouldRestoreFromUrl', () => {
  it('restores a first-party Home visit', () => {
    expect(shouldRestoreFromUrl('https://www.impact-agent.me/', true, false)).toBe(true);
  });

  it('does not restore a nameless site-login enroll — that forces the chooser', () => {
    expect(shouldRestoreFromUrl(SITE, true, true)).toBe(false);
  });

  it('restores org-create so Gather is not asked to sign in twice', () => {
    expect(shouldRestoreFromUrl(ORG, true, false)).toBe(true);
    expect(shouldRestoreFromUrl(ORG, false, true)).toBe(true);
  });

  it('does not restore org-create with no stored session', () => {
    expect(shouldRestoreFromUrl(ORG, false, false)).toBe(false);
  });

  it('never restores over a Google code return', () => {
    expect(shouldRestoreFromUrl(`${ORG}&code=abc`, true, true)).toBe(false);
  });
});

describe('restoring Home credentials for organization review', () => {
  const local = { token: 'local', via: 'Google', deploymentEpoch: 'current' };
  const cookie = { ...local, token: 'cookie' };
  const profile = { agent: 'person' };

  it('uses a verified local session when the shared cookie is unavailable', async () => {
    const check = vi.fn().mockResolvedValue(profile);
    expect(await restoreSavedSession(local, null, 'current', check)).toMatchObject({ ...local, profile, fromCookie: false });
    expect(check).toHaveBeenCalledWith('local');
  });

  it('tries the current cookie after the local credential expires', async () => {
    const check = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(profile);
    expect(await restoreSavedSession(local, cookie, 'current', check)).toMatchObject({ ...cookie, profile, fromCookie: true });
    expect(check.mock.calls).toEqual([['local'], ['cookie']]);
  });

  it('rejects unstamped or stale copies and verifies a duplicated token only once', async () => {
    const check = vi.fn().mockResolvedValue(null);
    expect(await restoreSavedSession({ ...local, deploymentEpoch: undefined }, { ...cookie, deploymentEpoch: 'old' }, 'current', check)).toBeNull();
    expect(check).not.toHaveBeenCalled();
    expect(await restoreSavedSession(local, { ...local }, 'current', check)).toBeNull();
    expect(check.mock.calls).toEqual([['local']]);
  });
});

it('finds the account named in the review even if the first valid browser session belongs to someone else', async () => {
  const local = { token: 'first', via: 'Google' }, cookie = { token: 'second', via: 'email' };
  const check = async (token: string) => ({ person: token });
  const result = await restoreSavedSession(local, cookie, undefined, check, profile => profile.person === 'second');
  expect(result).toMatchObject({ token: 'second', fromCookie: true });
  const different = await restoreSavedSession(local, cookie, undefined, check, profile => profile.person === 'third');
  expect(different?.token).toBe('first');
});
