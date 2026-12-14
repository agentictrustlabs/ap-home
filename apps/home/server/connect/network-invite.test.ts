import { describe, vi, it, expect, afterEach } from 'vitest';
import { networkInvitation } from './network-invite';
import { onRequestPost } from './app-invite';
import { origin } from '@ap-home/shared/network-mandate';
import { recordEmailFacet } from '../../src/lib/kv-indexer';

const send = vi.hoisted(() => vi.fn(async (_env: unknown, _msg: { text: string }) => ({ ok: true })));
vi.mock('../_lib/email-sender', () => ({
  sendEmail: send,
  emailSendingEnabled: () => true,
  esc: (s: string) => s,
}));
const sender = { clientId: 'saltexchange', person: '0x' + '1'.repeat(40) };
const recipient = { ...sender, person: '0x' + '2'.repeat(40) };
const mail = {
  network: 'invite',
  email: 'INVITED@example.test',
  name: 'alex.me',
  returnUrl: origin + '/join?community=1',
};
const db = new Map<string, string>();
const kv = {
  get: async (k: string) => db.get(k) ?? null,
  put: async (k: string, v: string) => {
    db.set(k, v);
  },
  delete: async (k: string) => {
    db.delete(k);
  },
};
const setup = (from = origin) => ({
  request: new Request('https://www.faithnet.me/connect/app-invite/email', {
    method: 'POST',
    headers: { origin: from },
    body: JSON.stringify(mail),
  }),
  env: { AUTH_CODES: kv } as never,
});
afterEach(() => {
  db.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('community invitation', () => {
  it('requires a Salt login, exact landing URL and expected origin and removes failed sends', async () => {
    expect((await onRequestPost(setup() as never)).status).toBe(401);
    expect((await networkInvitation(setup(), { ...sender, clientId: 'other' }, mail)).status).toBe(403);
    expect((await networkInvitation(setup('https://example.org'), sender, mail)).status).toBe(403);
    expect((await networkInvitation(setup(), sender, { ...mail, returnUrl: origin + '/join?partner=1' })).status).toBe(
      400
    );
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce({ ok: false });
    expect((await networkInvitation(setup(), sender, mail)).status).toBe(502);
    expect(db.size).toBe(0);
  });
  it('encrypts the invitation, restricts review to a verified recipient and never creates a connection', async () => {
    vi.useFakeTimers();
    const result = await networkInvitation(setup(), sender, mail);
    expect(await result.json()).toEqual({ ok: true, delivery: 'sent' });
    const link = send.mock.calls[0]![1].text.split('\n').at(-1)!;
    expect(link).toMatch(/^https:\/\/saltexchange\.faithnet\.town\/join\?community=1#connect=[a-f0-9]{64}$/);
    const token = link.split('#connect=')[1]!;
    expect(db.size).toBe(1);
    for (const secret of [mail.name, sender.person, token, mail.email.toLowerCase()])
      expect(JSON.stringify([...db])).not.toContain(secret);
    const review = { network: 'review', token };
    expect((await networkInvitation(setup(), recipient, review)).status).toBe(403);
    await recordEmailFacet(kv as never, mail.email, recipient.person as never);
    const before = [...db];
    expect(await (await networkInvitation(setup(), recipient, review)).json()).toEqual({
      ok: true,
      person: sender.person,
      name: mail.name,
    });
    expect((await networkInvitation(setup(), sender, review)).status).toBe(403);
    expect([...db]).toEqual(before);
    vi.advanceTimersByTime(14 * 86400000);
    expect((await networkInvitation(setup(), recipient, review)).status).toBe(410);
  });
});
