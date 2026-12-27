import { describe, vi, it, expect, afterEach } from 'vitest';
import { networkInvitation } from './network-invite';
import { onRequestPost } from './app-invite';
import { networkHost, origin } from '@ap-home/shared/network-mandate';
import { recordEmailFacet } from '../../src/lib/kv-indexer';

const send = vi.hoisted(() => vi.fn(async (_env: unknown, _msg: { text: string }): Promise<{ ok: boolean; failure?: string }> => ({ ok: true })));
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
  incr: async (k: string) => {
    const count = Number(db.get(k) ?? 0) + 1;
    db.set(k, String(count));
    return count;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
    send.mockResolvedValueOnce({ ok: false, failure: 'rejected' });
    expect((await networkInvitation(setup(), sender, mail)).status).toBe(502);
    expect(db.size).toBe(0);
  });
  const request = { ...mail, owner: sender.person, operationId: crypto.randomUUID() };
  const submit = (body = request) => networkInvitation(setup(), sender, body);
  it('binds each attempt to its owner, refuses invalid operation IDs and sends once under concurrency', async () => {
    expect((await submit({ ...request, owner: recipient.person })).status).toBe(403);
    expect((await submit({ ...request, operationId: 'invalid' })).status).toBe(400);
    expect((await networkInvitation(setup(), sender, { ...mail, operationId: request.operationId })).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const results = await Promise.all([submit(), submit()]);
    expect(results.some(r => r.ok)).toBe(true);
    expect(await (await submit({ ...request, email: mail.email.toLowerCase() })).json()).toEqual({ok:true,delivery:'sent'});
    expect(send).toHaveBeenCalledTimes(1);
    for (const secret of [request.name, request.owner, request.operationId, mail.email.toLowerCase()])
      expect(JSON.stringify([...db])).not.toContain(secret);
    expect((await submit({ ...request, email: 'other@example.test' })).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('retains the original recipient link after an ambiguous acknowledgement and never resends it', async () => {
    send.mockRejectedValueOnce(new Error('lost response'));
    const unknown = {ok:false,code:'network_email_unconfirmed'};
    expect(await (await submit()).json()).toEqual(unknown);
    expect(await (await submit()).json()).toEqual(unknown);
    expect(send).toHaveBeenCalledTimes(1);
    const token = send.mock.calls[0]![1].text.split('#connect=')[1];
    await recordEmailFacet(kv as never, mail.email, recipient.person as never);
    expect((await networkInvitation(setup(), recipient, {network:'review',token})).ok).toBe(true);
  });
  it('permits an exact retry when storage or the local mail limit refused before delivery', async () => {
    vi.spyOn(kv, 'put').mockRejectedValueOnce(new Error('offline'));
    expect(await (await submit()).json()).toEqual({ok:false,code:'network_invite_storage_unavailable'});
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce({ ok: false, failure: 'rate_limited' });
    expect((await submit()).status).toBe(429);
    expect(db.size).toBe(0);
    expect((await submit()).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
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

describe('private invitation by named agent', () => {
  const message = {
    network: 'message',
    name: 'sam.me',
    owner: sender.person,
    person: recipient.person,
    returnUrl: mail.returnUrl,
    operationId: crypto.randomUUID(),
  };
  const selected = {
    owner: sender.person,
    person: recipient.person,
    name: message.name,
    senderName: 'alex.me',
    mode: 'message',
  };
  const attempt = (body = message) => {
    const context = setup();
    context.request.headers.set('authorization', 'Bearer app-session');
    return networkInvitation(context, sender, body);
  };
  function agent() {
    const sendMessage = vi.fn(async (_data: Record<string, string>) => Response.json({ ok: true, messageId: 'sent' }));
    const check = vi.fn(async () => Response.json(selected));
    const transport = vi.fn(async (url: string, options: RequestInit) => {
      const data = JSON.parse(String(options.body));
      if (url === networkHost + '/network') return check();
      if (url === networkHost + '/interactions/' + sender.person + '/messaging.send') return sendMessage(data);
      throw new Error('Unexpected route');
    });
    vi.stubGlobal('fetch', transport);
    return { check, sendMessage, transport };
  }
  const review = (data: Record<string, string>) => ({ network: 'review', token: data.bodyText.split('#connect=')[1] });

  it('checks both accounts, sends once through the owner and restricts review to the exact recipient', async () => {
    vi.useFakeTimers();
    const { transport, sendMessage } = agent();
    const result = await attempt();
    expect(await result.json()).toEqual({ ok: true, delivery: 'message' });
    const check = transport.mock.calls[0]![1];
    expect(check).toMatchObject({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { authorization: 'Bearer app-session', origin },
    });
    expect(JSON.parse(String(check.body))).toEqual({
      owner: sender.person,
      action: 'inviteTarget',
      name: message.name,
      person: recipient.person,
    });
    expect(transport.mock.calls[1]![1]).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
    const data = sendMessage.mock.calls[0]![0];
    expect(data).toMatchObject({
      session: 'app-session',
      recipient: recipient.person,
      operationId: expect.any(String),
    });
    expect(data.bodyText).toContain(selected.senderName);
    expect(data.bodyText).toMatch(/https:\/\/saltexchange\.faithnet\.town\/join\?community=1#connect=[a-f0-9]{64}$/);
    expect(await (await attempt()).json()).toEqual({ ok: true, delivery: 'message' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    const link = review(data);
    for (const secret of [
      sender.person,
      recipient.person,
      message.name,
      selected.senderName,
      link.token,
      'app-session',
      message.operationId,
    ])
      expect(JSON.stringify([...db])).not.toContain(secret);
    expect((await networkInvitation(setup(), sender, link)).status).toBe(403);
    expect((await networkInvitation(setup(), { ...sender, person: '0x' + '3'.repeat(40) }, link)).status).toBe(403);
    expect(await (await networkInvitation(setup(), recipient, link)).json()).toEqual({
      ok: true,
      name: selected.senderName,
      person: sender.person,
      channel: 'message',
    });
    vi.advanceTimersByTime(14 * 86400000);
    expect((await networkInvitation(setup(), recipient, link)).status).toBe(410);
  });

  it('refuses invalid inputs, changes in invite mode, changed names, and mismatched accounts before sending', async () => {
    const { check, sendMessage } = agent();
    expect((await networkInvitation(setup(), sender, message)).status).toBe(401);
    expect((await attempt({ ...message, owner: recipient.person })).status).toBe(403);
    expect((await attempt({ ...message, person: sender.person })).status).toBe(400);
    expect((await attempt({ ...message, returnUrl: 'https://example.org' })).status).toBe(400);
    expect((await attempt({ ...message, operationId: '' })).status).toBe(400);
    expect(check).not.toHaveBeenCalled();
    for (const change of [
      { mode: 'connect' },
      { name: 'eve.me' },
      { owner: recipient.person },
      { person: sender.person },
      { senderName: 'bad' },
    ]) {
      check.mockResolvedValueOnce(Response.json({ ...selected, ...change }));
      expect((await attempt()).status).toBe(409);
    }
    check.mockImplementation(async () => Response.json({ error: 'details' }, { status: 503 }));
    const failed = await attempt();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ok:false, code:'network_invite_check_unavailable'});
    expect(sendMessage).not.toHaveBeenCalled();
    expect(db.size).toBe(0);
  });

  it('rechecks a transient lookup only, and gives a slower membership lookup time to finish', async () => {
    const { check, sendMessage, transport } = agent();
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    check.mockResolvedValueOnce(Response.json({}, { status:503 }));
    expect((await attempt()).ok).toBe(true);
    expect(deadline.mock.calls[0]![0]).toBeGreaterThan(15000);
    expect(transport.mock.calls[0]![1].signal).toBe(transport.mock.calls[1]![1].signal);
    expect(check).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('preserves specific verification errors without leaking upstream diagnostics or switching channels', async () => {
    const { check, sendMessage } = agent();
    const code = 'network_workspace_access_required';
    check.mockResolvedValueOnce(Response.json({ code, error:'private' }, {status:503}));
    expect(await (await attempt()).json()).toEqual({ok:false,code});
    check.mockResolvedValueOnce(Response.json({}, {status:401}));
    expect((await attempt()).status).toBe(401);
    expect(check).toHaveBeenCalledTimes(2);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('reports an exhausted check deadline and a storage outage before delivery', async () => {
    const { check, sendMessage } = agent();
    vi.spyOn(AbortSignal,'timeout').mockReturnValueOnce(AbortSignal.abort());
    check.mockRejectedValueOnce(new Error('private'));
    expect(await (await attempt()).json()).toEqual({ok:false,code:'network_invite_check_timeout'});
    vi.spyOn(kv,'put').mockRejectedValueOnce(new Error('private'));
    expect(await (await attempt()).json()).toEqual({ok:false,code:'network_invite_storage_unavailable'});
    expect(sendMessage).not.toHaveBeenCalled();
    expect(db.size).toBe(0);
    expect((await attempt()).ok).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('offers a manual retry only on an explicit refusal before delivery', async () => {
    const { sendMessage } = agent();
    sendMessage.mockResolvedValueOnce(Response.json({code:'recipient-audit-unrecorded', retryable:true}, {status:503}));
    expect(await (await attempt()).json()).toEqual({ok:false,code:'network_messaging_recipient_unavailable'});
    expect(db.size).toBe(0);
    sendMessage.mockResolvedValueOnce(Response.json({error:'interactions grant is stale — renew'}, {status:409}));
    expect(await (await attempt()).json()).toEqual({ok:false,code:'network_messaging_renewal_required'});
    expect(db.size).toBe(0);
    sendMessage.mockResolvedValueOnce(Response.json({error:'delivery rejected by the recipient: interactions grant is stale'}, {status:409}));
    expect((await attempt()).status).toBe(502);
    expect((await attempt()).status).toBe(502);
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['wire_absent', 'network_messaging_approval_required'],
    ['recipient_not_in_wire', 'network_messaging_approval_required'],
    ['session_leaf_required', 'network_messaging_renewal_required'],
  ])('allows retry with the same operation after %s, without exposing details', async (reason, code) => {
    const { sendMessage } = agent();
    const refusal = reason === 'session_leaf_required' ? { error: reason } : { code: reason };
    sendMessage.mockResolvedValueOnce(Response.json({ ...refusal, detail: 'private' }, { status: 409 }));
    const first = await attempt();
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({ ok: false, code });
    expect(db.size).toBe(0);
    expect((await attempt()).ok).toBe(true);
    expect(sendMessage.mock.calls[1]![0].operationId).toBe(sendMessage.mock.calls[0]![0].operationId);
  });

  it('keeps a potentially delivered link valid and prevents repeated delivery after a lost response', async () => {
    const { sendMessage } = agent();
    sendMessage.mockRejectedValueOnce(new Error('private'));
    for (const result of await Promise.all([attempt(), attempt()])) {
      expect(result.status).toBe(502);
      expect(await result.json()).toEqual({ ok: false, code: 'network_messaging_unconfirmed' });
    }
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const link = review(sendMessage.mock.calls[0]![0]);
    expect((await networkInvitation(setup(), recipient, link)).ok).toBe(true);
  });

  it('recognizes delivery even if the sender’s own inbox could not save its copy', async () => {
    const { sendMessage } = agent();
    sendMessage.mockResolvedValueOnce(
      Response.json({ code: 'sender_copy_unrecorded', delivered: true }, { status: 409 })
    );
    expect(await (await attempt()).json()).toEqual({ ok: true, delivery: 'message' });
    expect((await networkInvitation(setup(), recipient, review(sendMessage.mock.calls[0]![0]))).ok).toBe(true);
  });
});
