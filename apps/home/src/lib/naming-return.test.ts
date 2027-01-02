import { expect, it } from 'vitest';
import { namingAppRequest, namingReturnUrl, suggestedLabel } from './naming-return';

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
