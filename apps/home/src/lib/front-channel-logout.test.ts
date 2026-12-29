import { expect, it } from 'vitest';
import { frontChannelLogouts, nextLogoutHop } from './front-channel-logout';

it('sends a person signing out only through apps that return to the Home they left', () => {
  for (const id of ['ap1', 'ap3'])
    expect(frontChannelLogouts(`https://${id}.agenticprimitives.net`)).toEqual(['https://seed-reader.faithnet.io/sso-logout']);
  expect(frontChannelLogouts('https://www.faithnet.me')).toContain('https://bible.faithnet.io/sso-logout');
  // A Home with no verified list is never sent through an app that knows only Faithnet.
  expect(frontChannelLogouts('https://new-estate.example')).toEqual([]);
});

it('walks every app once between the first and the last page, carrying the way back unread', () => {
  const home = 'https://www.faithnet.me', apps = frontChannelLogouts(home), ret = 'https://seed-reader.faithnet.io/?a=1&b=2';
  const seen = [apps[0]];
  let back = new URL(`${home}/logout?fc=1&return=${encodeURIComponent(ret)}`);
  for (let next = nextLogoutHop(home, back.searchParams); next; next = nextLogoutHop(home, back.searchParams)) {
    const u = new URL(next);
    seen.push(u.origin + u.pathname);
    back = new URL(u.searchParams.get('return')!);
    expect([back.origin + back.pathname, back.searchParams.get('return')]).toEqual([`${home}/logout`, ret]);
  }
  expect(seen).toEqual(apps);
  expect(back.searchParams.get('fc')).toBe(String(apps.length)); // the page's again
});

it('leaves the start, the end, anything odd and other Homes to the page', () => {
  const at = (q: string, home = 'https://www.faithnet.me') => nextLogoutHop(home, new URLSearchParams(q));
  for (const q of ['', 'fc=0', 'fc=-1', 'fc=1.5', 'fc=99', 'fc=x', 'fc=constructor']) expect(at(q)).toBeNull();
  expect(at('fc=1', 'https://ap1.agenticprimitives.net')).toBeNull();
  expect(at('fc=1', 'https://new-estate.example')).toBeNull();
});
