import { expect, it } from 'vitest';
import { appDisplayName, approveNameRequest, approveNameView, nameTakenReturnUrl, namingAppRequest, namingReturnUrl, suggestedLabel } from './naming-return';

const apps = [{ client_id: 'ws-estate-teams', name: 'Teams', redirect_uris: ['https://teams.example/', 'https://teams-web-estate.operator.workers.dev/'] },
  { client_id: 'other', redirect_uris: ['https://other.example/cb'] }];
const ask = (q: Record<string, string>) => namingAppRequest('?' + new URLSearchParams(q), apps);

it('takes a registered app, one of its own return addresses, and a label to offer', () => {
  expect(ask({ app: 'ws-estate-teams', return: 'https://teams.example/', suggest: 'sam-rider' }))
    .toEqual({ clientId: 'ws-estate-teams', appName: 'Teams', returnTo: 'https://teams.example/', suggest: 'sam-rider' });
  expect(ask({ app: 'other', return: 'https://other.example/cb' })).toEqual({ clientId: 'other', appName: 'other', returnTo: 'https://other.example/cb', suggest: '' });
});
it.each([
  { app: 'unknown', return: 'https://teams.example/' },
  { app: 'ws-estate-teams', return: 'https://evil.example/' },
  { app: 'ws-estate-teams', return: 'https://teams.example' },
  { app: 'ws-estate-teams', return: 'https://teams.example/?next=1' },
  { app: 'ws-estate-teams', return: 'https://other.example/cb' },
  { app: 'ws-estate-teams', return: 'javascript:alert(1)' },
  { app: 'ws-estate-teams' }, { return: 'https://teams.example/' }, {},
])('is no request at all for %j', (q) => expect(ask(q as Record<string, string>)).toBeNull());
it('offers only what the claim field would take', () => {
  expect(suggestedLabel('Sam Rider!')).toBe('samrider');
  expect(suggestedLabel('-Sam-Rider-')).toBe('sam-rider');
  expect(suggestedLabel('<script>')).toBe('script');
  expect(suggestedLabel('a'.repeat(80))).toHaveLength(63);
  expect(suggestedLabel(null)).toBe('');
  expect(ask({ app: 'ws-estate-teams', return: 'https://teams.example/', suggest: '"><img>' })?.suggest).toBe('img');
});
it('goes back with the label the person holds, and nothing else added', () => {
  expect(namingReturnUrl('https://teams.example/', 'sam-rider.me')).toBe('https://teams.example/?named=sam-rider');
  expect(namingReturnUrl('https://teams.example/', 'Sam-Rider')).toBe('https://teams.example/?named=sam-rider');
  expect(namingReturnUrl('https://other.example/cb?x=1', 'sam.me')).toBe('https://other.example/cb?x=1&named=sam');
  expect(namingReturnUrl('https://teams.example/', '')).toBe('https://teams.example/');
});

it('calls a Studio workspace by the Home’s name, never by its short id, and leaves every other app its own', () => {
  expect(appDisplayName({ client_id: 'ws-estate-teams', name: 'teams' }, 'Hope Riders')).toBe('Hope Riders');
  expect(appDisplayName({ client_id: 'ws-estate-teams', name: 'teams' })).toBe('teams');
  expect(appDisplayName({ client_id: 'reader', name: 'Seed Reader' }, 'Hope Riders')).toBe('Seed Reader');
  expect(appDisplayName({ client_id: 'other' }, 'Hope Riders')).toBe('other');
  expect(ask({ app: 'ws-estate-teams', return: 'https://teams.example/' })?.appName).toBe('Teams');
  expect(namingAppRequest('?' + new URLSearchParams({ app: 'ws-estate-teams', return: 'https://teams.example/' }), apps, 'Hope Riders')?.appName).toBe('Hope Riders');
});

const approve = (q: Record<string, string>) => approveNameRequest('?' + new URLSearchParams(q), apps, 'Hope Riders');
it('one OK: a registered app, its own return address, and the name the person chose there', () => {
  expect(approve({ app: 'ws-estate-teams', return: 'https://teams.example/', name: 'Sam-Rider' }))
    .toEqual({ clientId: 'ws-estate-teams', appName: 'Hope Riders', returnTo: 'https://teams.example/', label: 'sam-rider' });
});
it.each([
  { app: 'unknown', return: 'https://teams.example/', name: 'sam-rider' },
  { app: 'ws-estate-teams', return: 'https://evil.example/', name: 'sam-rider' },
  { app: 'ws-estate-teams', return: 'https://teams.example', name: 'sam-rider' },
  { app: 'ws-estate-teams', return: 'https://teams.example/' },
  { app: 'ws-estate-teams', return: 'https://teams.example/', name: '' },
  { app: 'ws-estate-teams', return: 'https://teams.example/', name: 'ab' },
  { app: 'ws-estate-teams', return: 'https://teams.example/', name: '<>' },
  { app: 'ws-estate-teams', return: 'https://teams.example/', suggest: 'sam-rider' },
])('one OK is not valid for %j', (q) => expect(approve(q as unknown as Record<string, string>)).toBeNull());
it('what the app gets back in each outcome', () => {
  const back = 'https://teams.example/';
  expect(namingReturnUrl(back, 'sam-rider.me')).toBe('https://teams.example/?named=sam-rider'); // set now, or held already
  expect(nameTakenReturnUrl(back, 'sam-rider')).toBe('https://teams.example/?name_taken=sam-rider'); // choose another
  expect(nameTakenReturnUrl('https://other.example/cb?x=1', 'sam')).toBe('https://other.example/cb?x=1&name_taken=sam');
});
it('shows one face at a time', () => {
  const request = approve({ app: 'ws-estate-teams', return: 'https://teams.example/', name: 'sam-rider' });
  const ready = { request, heldName: null, address: '0x' + '1'.repeat(40), deployed: true, route: 'commons' as const, priced: false };
  expect(approveNameView({ ...ready, request: null })).toBe('invalid');
  expect(approveNameView({ ...ready, request: null, heldName: 'sam.me' })).toBe('invalid');
  expect(approveNameView({ ...ready, heldName: 'sam.me' })).toBe('already');
  expect(approveNameView({ ...ready, heldName: 'sam.me', deployed: false, route: 'unavailable' })).toBe('already');
  expect(approveNameView({ ...ready, address: null })).toBe('not-ready');
  expect(approveNameView({ ...ready, deployed: false })).toBe('not-ready');
  expect(approveNameView({ ...ready, route: 'checking' })).toBe('loading');
  expect(approveNameView({ ...ready, route: 'unavailable' })).toBe('elsewhere');
  expect(approveNameView({ ...ready, route: 'local', priced: true })).toBe('elsewhere');
  expect(approveNameView({ ...ready, route: 'local' })).toBe('confirm');
  expect(approveNameView(ready)).toBe('confirm');
});
