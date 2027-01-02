import { expect, it } from 'vitest';
import { applyProfileFields, approveProfileRequest, approveProfileView, plainLine, profileChanges, profileReturnUrl, splitFullName } from './profile-return';

const apps = [{ client_id: 'ws-estate-teams', name: 'teams', redirect_uris: ['https://teams.example/', 'https://teams-web-estate.operator.workers.dev/'] },
  { client_id: 'other', name: 'Other', redirect_uris: ['https://other.example/cb'] }];
const ok = { app: 'ws-estate-teams', return: 'https://teams.example/' };
const ask = (q: Record<string, string>, brand?: string) => approveProfileRequest('?' + new URLSearchParams(q), apps, brand);

it('takes a registered app, one of its own return addresses, and the fields it may ask for', () => {
  expect(ask({ ...ok, name: 'Sam Rider', about: 'I ride for my friend.' }, 'CC Teams'))
    .toEqual({ clientId: 'ws-estate-teams', appName: 'CC Teams', returnTo: 'https://teams.example/', fields: { firstName: 'Sam', lastName: 'Rider', about: 'I ride for my friend.' } });
  expect(ask({ app: 'other', return: 'https://other.example/cb', about: '' })?.fields).toEqual({ about: '' }); // an empty line clears it
  expect(ask({ ...ok, first: 'Mary Ann', last: 'Rider' })?.fields).toEqual({ firstName: 'Mary Ann', lastName: 'Rider' });
  expect(ask({ ...ok, first: 'Sam' })?.fields).toEqual({ firstName: 'Sam' }); // the last name is left as it is
  expect(ask({ ...ok, first: 'Sam', last: '' })?.fields).toEqual({ firstName: 'Sam', lastName: '' });
});
it('is no request for an unknown app, an address the app did not register, or nothing to change', () => {
  for (const q of [{ app: 'nobody', return: 'https://teams.example/', name: 'Sam Rider' }, { ...ok, return: 'https://elsewhere.example/', name: 'Sam Rider' },
    { ...ok, return: 'https://teams.example/x', name: 'Sam Rider' }, { app: 'other', return: 'https://teams.example/', name: 'Sam Rider' },
    { return: 'https://teams.example/', name: 'Sam Rider' }, ok, { ...ok, name: '   ' }, { ...ok, last: 'Rider' }]) expect(ask(q as Record<string, string>)).toBeNull();
});
it('asks for nothing but the name and the line about them, whatever else the address carries', () => {
  const r = ask({ ...ok, name: 'Sam Rider', email: 'sam@example.org', phone: '1', photo: 'https://images.example/a.jpg', agent_name: 'sam-rider', label: 'x', organizationName: 'Org' });
  expect(r?.fields).toEqual({ firstName: 'Sam', lastName: 'Rider' });
});
it('keeps text plain and short', () => {
  expect(plainLine('  Sam\n\t<b>Rider</b>\u202e\u0000  ', 80)).toBe('Sam b Rider /b');
  expect(plainLine('x'.repeat(500), 300)).toHaveLength(300);
  expect(plainLine(null, 10)).toBe('');
  expect(splitFullName('Sam')).toEqual({ firstName: 'Sam', lastName: '' });
  expect(splitFullName('  Mary   Ann  Rider ')).toEqual({ firstName: 'Mary Ann', lastName: 'Rider' });
  expect(splitFullName('')).toEqual({ firstName: '', lastName: '' });
  const long = splitFullName('a'.repeat(100) + ' ' + 'b'.repeat(100));
  expect(long.firstName.length).toBeLessThanOrEqual(40);
  expect(long.lastName.length).toBeLessThanOrEqual(40);
  expect(ask({ ...ok, name: '<script>alert(1)</script> Rider', about: 'a'.repeat(999) })?.fields).toEqual({ firstName: 'script alert(1) /script', lastName: 'Rider', about: 'a'.repeat(300) });
});
it('sets only the asked fields, and leaves every other field of the profile as it was', () => {
  const contact = { firstName: 'S', lastName: 'Old', about: 'before', email: 'sam@example.org', phone: '1', photo: 'data:image/png;base64,AAAA', organizationName: 'Org' };
  expect(applyProfileFields(contact, { firstName: 'Sam', lastName: 'Rider' })).toEqual({ ...contact, firstName: 'Sam', lastName: 'Rider' });
  expect(applyProfileFields(contact, { firstName: 'Sam' })).toEqual({ ...contact, firstName: 'Sam' });
  const cleared = applyProfileFields(contact, { firstName: 'Sam', lastName: '', about: '' });
  expect(cleared).toEqual({ firstName: 'Sam', email: 'sam@example.org', phone: '1', photo: contact.photo, organizationName: 'Org' });
  expect(contact.about).toBe('before'); // never changed in place
});
it('lists only what changes, before and after', () => {
  const contact = { firstName: 'Sam', lastName: 'Rider', about: 'before' };
  expect(profileChanges(contact, { firstName: 'Sam', lastName: 'Rider', about: 'before' })).toEqual([]);
  expect(profileChanges(contact, { firstName: 'Sam', lastName: 'Rider', about: 'after' })).toEqual([{ key: 'about', label: 'About you', before: 'before', after: 'after' }]);
  expect(profileChanges({}, { firstName: 'Sam', lastName: 'Rider' })).toEqual([{ key: 'name', label: 'Name', before: '', after: 'Sam Rider' }]);
  expect(profileChanges(contact, { firstName: 'Samantha', about: '' })).toEqual([
    { key: 'name', label: 'Name', before: 'Sam Rider', after: 'Samantha Rider' }, { key: 'about', label: 'About you', before: 'before', after: '' }]);
});
it('shows the right face of the sheet', () => {
  const request = ask({ ...ok, name: 'Sam Rider' });
  const base = { request, address: '0x' + 'a'.repeat(40), hasSession: true, contact: {} as { firstName?: string; lastName?: string } | null | undefined, saved: false };
  expect(approveProfileView({ ...base, request: null })).toBe('invalid');
  expect(approveProfileView({ ...base, address: null })).toBe('not-ready');
  expect(approveProfileView({ ...base, hasSession: false })).toBe('not-ready');
  expect(approveProfileView({ ...base, contact: undefined })).toBe('loading');
  expect(approveProfileView({ ...base, contact: null })).toBe('unreadable');
  expect(approveProfileView(base)).toBe('confirm');
  expect(approveProfileView({ ...base, contact: { firstName: 'Sam', lastName: 'Rider' } })).toBe('unchanged');
  expect(approveProfileView({ ...base, contact: { firstName: 'Sam', lastName: 'Rider' }, saved: true })).toBe('saved');
});
it('goes back saying what happened, keeping the address it was given', () => {
  expect(profileReturnUrl('https://teams.example/', 'saved')).toBe('https://teams.example/?profile=saved');
  expect(profileReturnUrl('https://other.example/cb?x=1', 'unchanged')).toBe('https://other.example/cb?x=1&profile=unchanged');
});
