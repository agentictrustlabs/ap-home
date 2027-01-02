// The one-OK profile save is the profile form's save: read fresh, set the named fields, hand the whole to `saveProfileForm`.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  load: vi.fn(), form: vi.fn(), activate: vi.fn(),
  NotEnabled: class InteractionsNotEnabledError extends Error {},
}));
vi.mock('../profile-store', () => ({ loadImpactProfile: h.load, InteractionsNotEnabledError: h.NotEnabled }));
vi.mock('./profile-harness', () => ({ saveProfileForm: h.form }));
vi.mock('./onboarding', () => ({ activateInteractionsIfNeeded: h.activate, isKmsVia: (via: string) => via !== 'passkey' && via !== 'wallet' }));

import { readProfileContact, saveProfileFields } from './save-profile-fields';

const PERSON = ('0x' + 'a1'.repeat(20)) as `0x${string}`, session = { token: 'session-token' };
const stored = { v: 1 as const, contact: { firstName: 'S', email: 'sam@example.org', photo: 'data:image/png;base64,AAAA' }, attestations: [{ id: 'kept' }] };
beforeEach(() => { h.load.mockReset(); h.form.mockReset(); h.activate.mockReset(); });

it('saves through the profile form’s save, with everything it did not name left as it was', async () => {
  h.load.mockResolvedValue(stored);
  h.form.mockResolvedValue(undefined);
  const saved = await saveProfileFields(PERSON, { firstName: 'Sam', lastName: 'Rider', about: 'I ride.' }, session);
  expect(h.form).toHaveBeenCalledTimes(1);
  expect(h.form).toHaveBeenCalledWith({ person: PERSON, session, profile: { ...stored, contact: { ...stored.contact, firstName: 'Sam', lastName: 'Rider', about: 'I ride.' } } });
  expect(saved).toEqual({ ...stored.contact, firstName: 'Sam', lastName: 'Rider', about: 'I ride.' });
  expect(stored.contact.firstName).toBe('S');
});
it('fails when the form’s save fails, and when the profile cannot be read first', async () => {
  h.load.mockResolvedValue(stored);
  h.form.mockRejectedValue(new Error('refused'));
  await expect(saveProfileFields(PERSON, { firstName: 'Sam' }, session)).rejects.toThrow('refused');
  h.load.mockRejectedValue(new Error('unreadable'));
  h.form.mockClear();
  await expect(saveProfileFields(PERSON, { firstName: 'Sam' }, session)).rejects.toThrow('unreadable');
  expect(h.form).not.toHaveBeenCalled(); // never a save over a profile it could not read
});
it('turns on private storage without asking only for a credential that can, and with a prompt only from a click', async () => {
  const off = () => { h.load.mockReset(); h.load.mockRejectedValueOnce(new h.NotEnabled()).mockResolvedValue(stored); h.activate.mockReset(); h.activate.mockResolvedValue({ ok: true }); };
  off();
  expect(await readProfileContact(PERSON, 'email', session, false)).toEqual(stored.contact);
  expect(h.activate).toHaveBeenCalledWith(PERSON, 'email', { token: 'session-token' });
  off();
  await expect(readProfileContact(PERSON, 'passkey', session, false)).rejects.toBeInstanceOf(h.NotEnabled);
  expect(h.activate).not.toHaveBeenCalled();
  off();
  expect(await readProfileContact(PERSON, 'passkey', session, true)).toEqual(stored.contact);
  expect(h.activate).toHaveBeenCalledTimes(1);
  off();
  h.activate.mockResolvedValue({ ok: false });
  await expect(readProfileContact(PERSON, 'wallet', session, true)).rejects.toBeInstanceOf(h.NotEnabled);
  h.load.mockReset(); h.load.mockRejectedValue(new Error('other'));
  h.activate.mockClear();
  await expect(readProfileContact(PERSON, 'email', session, false)).rejects.toThrow('other');
  expect(h.activate).not.toHaveBeenCalled();
  h.load.mockReset(); h.load.mockResolvedValue({ v: 1 });
  expect(await readProfileContact(PERSON, 'email', session, false)).toEqual({});
});
