import { expect, it } from 'vitest';
import { frontChannelLogouts } from './front-channel-logout';

it('sends a person signing out only through apps that return to the Home they left', () => {
  for (const id of ['ap1', 'ap3'])
    expect(frontChannelLogouts(`https://${id}.agenticprimitives.net`)).toEqual(['https://seed-reader.faithnet.io/sso-logout']);
  expect(frontChannelLogouts('https://www.faithnet.me')).toContain('https://bible.faithnet.io/sso-logout');
  // A Home with no verified list is never sent through an app that knows only Faithnet.
  expect(frontChannelLogouts('https://new-estate.example')).not.toContain('https://bible.faithnet.io/sso-logout');
});
