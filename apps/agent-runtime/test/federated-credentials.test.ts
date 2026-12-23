import { describe, expect, it, vi } from 'vitest';
import { createHomeCredentialJourney, type JourneyOptions } from '../src/federated-credentials';
import { approveEstateBadge, privateIssuers } from '../src/federated-home-bindings';

function fixture() {
  let data: unknown = null;
  const ref = () => crypto.randomUUID();
  const receiptRef = ref(), offerRef = ref(), holder = ref(), request = ref(), mailboxVersion = ref(), challenge = ref();
  const confirmed = { state: 'recorded', receiptRef, offerRef } as const;
  const confirm = vi.fn(async () => confirmed);
  const proof = vi.fn(async () => 'presentation');
  const receipt = vi.fn(async () => true);
  const send = vi.fn(async () => ({ state: 'accepted' as const, challenge }));
  const offer = vi.fn(async () => ({ type: 'EmailVerified' as const, format: 'vc+jwt' as const, credential: 'private.credential.jwt' }));
  const opts: JourneyOptions<string> = {
    estate: 'estate-one', audience: '0x' + '1'.repeat(40), origin: 'https://home.example',
    subject: 'eip155:333:0x' + '2'.repeat(40),
    vault: { read: async () => structuredClone(data), write: async (_, r) => { data = structuredClone(r); } },
    checks: { open: async () => ({ holder, request, mailboxVersion }), proof, verify: async () => 'valid', receipt },
    issuers: { send, confirm, resume: async () => confirmed, receipt: async () => 'signed.connection.receipt', offer,
      registered: async () => { throw Error('unused'); } },
  };
  return { opts, send, proof, confirm, receipt, offer, view: () => structuredClone(data),
    act: (input: Parameters<ReturnType<typeof createHomeCredentialJourney>['act']>[0]) => createHomeCredentialJourney(opts).act(input),
  };
}
const start = { action: 'send', email: 'person@example.invalid' } as const;

describe('Home personal credential ceremony', () => {
  it('recovers an interrupted confirmation and keeps the connection separate from acceptance', async () => {
    const f = fixture();
    await f.act(start);
    f.confirm.mockRejectedValueOnce(new Error('response lost'));
    await expect(f.act({ action: 'confirm', code: '01234567' })).rejects.toThrow();
    expect(await f.act({ action: 'resume' })).toMatchObject({ email: 'offered', connected: false });
    expect(await f.act({ action: 'accept', type: 'EmailVerified' })).toMatchObject({ email: 'valid', connected: false });
    f.receipt.mockResolvedValueOnce(false);
    await expect(f.act({ action: 'connect' })).rejects.toThrow();
    expect(await f.act({ action: 'connect' })).toMatchObject({ connected: true });
    expect(await f.act({ action: 'disconnect' })).toMatchObject({ email: 'valid', connected: false });
    expect(await f.act({ action: 'connect' })).toMatchObject({ email: 'valid', connected: true });
    expect(f.receipt).toHaveBeenCalledTimes(2);
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.offer).toHaveBeenCalledOnce();
    expect(await f.act({ action: 'status' })).not.toHaveProperty('credential');
    for (const forbidden of [start.email, '01234567', 'signed.connection.receipt']) {
      expect(JSON.stringify(f.view())).not.toContain(forbidden);
      expect(JSON.stringify(f.proof.mock.calls)).not.toContain(forbidden);
    }
  });
  it('keeps the current code usable across refresh, duplicate send and an early resend', async () => {
    const f = fixture();
    let at = 10_000;
    f.opts.now = () => at;
    expect((await f.act(start)).retryAfterSeconds).toBe(30);
    const original = f.view();
    at += 29_999;
    for (const action of [start, {action:'status'}, {action:'resend'}] as const)
      expect((await f.act(action)).retryAfterSeconds).toBe(1);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.view()).toEqual(original);
    await expect(f.act({action:'confirm', code:'01234567'})).resolves.toMatchObject({connection:'verified'});
    expect(await f.act({action:'status'})).not.toHaveProperty('retryAfterSeconds');
  });

  it('permits a new code once the cooldown has elapsed', async () => {
    const f = fixture();
    let at = 0;
    f.opts.now = () => at;
    await f.act(start);
    at += 30_000;
    expect(await f.act({action:'status'})).not.toHaveProperty('retryAfterSeconds');
    const challenge = crypto.randomUUID();
    f.send.mockResolvedValueOnce({state:'accepted',challenge});
    expect((await f.act({action:'resend'})).retryAfterSeconds).toBe(30);
    expect(f.view()).toMatchObject({connection:{challenge}});
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('switches to a new mailbox challenge without carrying over the previous code or address', async () => {
    const f = fixture();
    await f.act(start);
    const corrected = 'corrected@example.invalid';
    const challenge = crypto.randomUUID();
    const refs = { request: crypto.randomUUID(), holder: crypto.randomUUID(), mailboxVersion: crypto.randomUUID() };
    f.opts.checks.open = async email => { expect(email).toBe(corrected); return refs; };
    f.send.mockResolvedValueOnce({ state: 'accepted', challenge });
    await f.act({ action: 'send', email: corrected });
    f.opts.issuers.confirm = async (_, current, code) => {
      if (current !== challenge || code !== '87654321') return { state: 'refused' };
      return { state: 'recorded', receiptRef: crypto.randomUUID(), offerRef: crypto.randomUUID() };
    };
    await expect(f.act({ action: 'confirm', code: '12345678' })).rejects.toThrow();
    expect(await f.act({ action: 'confirm', code: '87654321' })).toMatchObject({ email: 'offered', connected: false });
    await f.act({ action: 'connect' });
    expect(f.receipt).toHaveBeenCalledWith('signed.connection.receipt', expect.objectContaining({ ...refs, challenge }));
    for (const value of [start.email, corrected, '12345678', '87654321']) expect(JSON.stringify(f.view())).not.toContain(value);
  });
  it('does not upgrade a decline, misuse a challenge, or infer sponsorship', async () => {
    const f = fixture();
    await f.act(start);
    await expect(f.act({ action: 'confirm', code: '12345678', holder: 'other' } as never)).rejects.toThrow();
    expect(f.confirm).not.toHaveBeenCalled();
    await f.act({ action: 'confirm', code: '12345678' });
    await f.act({ action: 'decline', type: 'EmailVerified' });
    await expect(f.act({ action: 'accept', type: 'EmailVerified' })).rejects.toThrow();
    await expect(f.act({ action: 'quote', name: 'example.me' })).rejects.toThrow();
    f.opts.origin = 'https://other.example';
    await expect(f.act({ action: 'status' })).rejects.toThrow();
    expect(f.offer).not.toHaveBeenCalled();
  });
  it('refuses missing authority and unreadable vaults before sending', async () => {
    const f = fixture();
    f.proof.mockResolvedValueOnce('');
    await expect(f.act(start)).rejects.toThrow();
    f.opts.vault.read = async () => { throw Error('vault unavailable'); };
    await expect(f.act(start)).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('never follows an issuer redirect or returns unbound approval handles', async () => {
    const issuers = privateIssuers({ fetch: async req => {
      expect(req.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example' } });
    } });
    await expect(issuers.send('proof')).rejects.toThrow();
    const { opts } = fixture();
    const body = { consent: true, challenge: {
      audience: opts.audience, credits: 'credits', subject: opts.subject, expiry: Math.floor(Date.now() / 1000) + 20,
      requestDigest: '0x' + 'a'.repeat(64), nonce: 'test', payment: {}, policy: {},
    } };
    const env = { FEDERATED_HOLDER: { fetch: async () => Response.json({ presentationRef: crypto.randomUUID(), requestDigest: 'wrong' }) } };
    await expect(approveEstateBadge(env, opts, 'session', body)).rejects.toThrow('approval_refused');
  });
});
