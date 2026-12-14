import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageBubble } from './MessageBubble';
import { messagePreview } from './message-content';

const link = 'https://saltexchange.faithnet.town/join?community=1#connect=' + 'b'.repeat(64);
const bubble = (url: string, directMessage = true, mine = false) =>
  renderToStaticMarkup(createElement(MessageBubble, { mine, directMessage, body: 'Invite <Sam>\n\n' + url, time: '10:12' }));

describe('private Salt Exchange invitations', () => {
  it('renders the exact link in received direct messages and preserves the escaped text', () => {
    const html = bubble(link);
    expect(html).toContain('Invite &lt;Sam&gt;');
    expect(html).toContain('href="' + link + '"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Review Salt Exchange invitation');
    expect(messagePreview(link)).toBe('Salt Exchange invitation');
  });
  it('leaves other messages, discussions, malformed tokens and lookalike sites as text', () => {
    for (const html of [
      bubble(link, false), bubble(link, true, true),
      bubble(link.slice(0, -1)), bubble(link + 'b'), bubble(link + '?next=1'),
      bubble(link.replace('town', 'town.test')), bubble(link.replace('https:', 'http:')),
      bubble('https://other.test/#' + link),
    ]) expect(html).not.toContain('<a ');
  });
});
