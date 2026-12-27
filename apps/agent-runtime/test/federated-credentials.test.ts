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
    checks: { open: async () => ({ holder, request, mailboxVersion }), restartable: async () => false,
      proof, verify: async () => 'valid', receipt },
    issuers: { send, confirm, resume: async () => confirmed, receipt: async () => 'signed.connection.receipt', offer,
      registered: async () => { throw Error('unused'); } },
  };
  return { opts, send, proof, confirm, confirmed, receipt, offer, view: () => structuredClone(data),
    act: (input: Parameters<ReturnType<typeof createHomeCredentialJourney>['act']>[0]) => createHomeCredentialJourney(opts).act(input),
  };
}
const start = { action: 'send', email: 'person@example.invalid' } as const;
const confirmAndSave = { action: 'confirm-and-save', code: '01234567' } as const;
const connectAndSave = { action: 'connect-and-save' } as const;
const restart = { action: 'restart', email: start.email } as const;

describe('Home personal credential ceremony', () => {
  it('gives the holder their own credential only while it verifies, and writes nothing', async () => {
    const f = fixture(), give = (command: unknown) => createHomeCredentialJourney(f.opts).exportHeld(command);
    await expect(give({ action: 'export', type: 'EmailVerified' })).rejects.toThrow('not_exportable');
    await f.act(start);
    await f.act(confirmAndSave);
    const before = f.view();
    expect(await give({ action: 'export', type: 'EmailVerified' })).toEqual({ format: 'vc+jwt', mediaType: 'application/vc+jwt', credential: before.EmailVerified.held.credential });
    await expect(give({ action: 'export', type: 'NameRegistered' })).rejects.toThrow('not_exportable');
    for (const bad of [{ action: 'export' }, { action: 'export', type: 'EstateMember' }, { action: 'export', type: 'EmailVerified', to: 'x' }])
      await expect(give(bad)).rejects.toThrow('credential_action_refused');
    for (const standing of ['suspended', 'revoked', 'unknown'] as const) {
      f.opts.checks.verify = async () => standing;
      await expect(give({ action: 'export', type: 'EmailVerified' })).rejects.toThrow('not_exportable');
    }
    f.opts.checks.verify = async () => { throw Error('offline'); };
    await expect(give({ action: 'export', type: 'EmailVerified' })).rejects.toThrow('not_exportable');
    f.opts.checks.verify = async () => 'valid';
    f.opts.subject = f.opts.subject.replace(/.$/, c => c === '1' ? '2' : '1');
    await expect(give({ action: 'export', type: 'EmailVerified' })).rejects.toThrow('not_exportable');
    expect(f.view()).toEqual(before);
  });

  it.each(['code','offer'])('restarts an expired pending %s only at the holder’s confirmed deadline', async pending => {
    const f = fixture();
    let now = 10_999;
    const deadline = now + 3_600_000;
    const refs = await f.opts.checks.open(start.email, f.opts);
    f.opts.now = () => now;
    f.opts.checks.restartable = async (_, binding) => binding.request === refs.request && now >= deadline;
    await f.act(start);
    if (pending === 'offer') await f.act({ action:'confirm', code:confirmAndSave.code });
    const original = f.view();
    now = deadline - 1;
    expect(await f.act({action:'status'})).not.toHaveProperty('emailRestartAvailable');
    await expect(f.act(restart)).rejects.toThrow();
    now++;
    expect(await f.act({action:'status'})).toMatchObject({emailRestartAvailable:true});
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.view()).toEqual(original);
    await expect(f.act(restart)).rejects.toThrow(); // old refs cannot carry a new issuance
    const fresh = {request:crypto.randomUUID(), mailboxVersion:crypto.randomUUID(), holder:crypto.randomUUID()};
    f.opts.checks.open = async (email,_,previous) => {
      expect(email).toBe(start.email);
      expect(previous).toEqual(refs);
      return fresh;
    };
    f.send.mockRejectedValueOnce(Error('offline'));
    await expect(f.act(restart)).rejects.toThrow();
    expect(f.view()).toEqual(original);
    const challenge = crypto.randomUUID();
    f.send.mockResolvedValueOnce({state:'accepted',challenge});
    const view = await f.act(restart);
    expect(view).toMatchObject({connection:'code', email:'none', connected:false, retryAfterSeconds:30});
    expect(view).not.toHaveProperty('emailRestartAvailable');
    expect(f.view()).toMatchObject({connection:{...fresh, challenge}});
    expect(f.view()).not.toHaveProperty('EmailVerified');
    expect(JSON.stringify(f.view())).not.toContain(start.email);
    await expect(f.act(restart)).rejects.toThrow();
    expect(f.send).toHaveBeenCalledTimes(3);
  });

  it('keeps the offer usable when only the five-minute connection receipt has expired', async () => {
    const f = fixture();
    let now = 10_999;
    f.opts.now = () => now;
    await f.act(start);
    await f.act({action:'confirm',code:confirmAndSave.code});
    now = 309_999;
    expect(await f.act({action:'status'})).not.toHaveProperty('emailReceiptExpired');
    now++;
    const view = await f.act({action:'status'});
    expect(view).toMatchObject({emailReceiptExpired:true, email:'offered'});
    expect(view).not.toHaveProperty('emailRestartAvailable');
    await expect(f.act(restart)).rejects.toThrow();
    expect(await f.act({action:'accept',type:'EmailVerified'})).toMatchObject({email:'valid',connected:false});
    expect(f.send).toHaveBeenCalledOnce();
  });

  it('never assumes an undated v1 offer expired when the holder cannot answer', async () => {
    const f = fixture();
    await f.act(start);
    await f.act({action:'confirm',code:confirmAndSave.code});
    const legacy = f.view() as {connection:{receiptExpiresBy?:number}};
    delete legacy.connection.receiptExpiresBy;
    f.opts.vault.read = async () => structuredClone(legacy);
    f.opts.checks.restartable = async () => { throw Error('unavailable'); };
    const view = await f.act({action:'status'});
    expect(view).not.toHaveProperty('emailReceiptExpired');
    expect(view).not.toHaveProperty('emailRestartAvailable');
    await expect(f.act(restart)).rejects.toThrow();
    f.opts.checks.restartable = async () => true;
    expect((await f.act({action:'status'})).emailRestartAvailable).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each(['accept','decline','connect','disconnect'] as const)('never restarts over an explicit %s decision', async decision => {
    const f = fixture();
    await f.act(start);
    await f.act({action:'confirm',code:confirmAndSave.code});
    if (decision === 'accept' || decision === 'decline') await f.act({action:decision,type:'EmailVerified'});
    else {
      await f.act({action:'connect'});
      if (decision === 'disconnect') await f.act({action:'disconnect'});
    }
    const saved = f.view();
    f.opts.checks.restartable = vi.fn(async () => true);
    expect(await f.act({action:'status'})).not.toHaveProperty('emailRestartAvailable');
    await expect(f.act(restart)).rejects.toThrow();
    expect(f.opts.checks.restartable).not.toHaveBeenCalled();
    expect(f.view()).toEqual(saved);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it('checkpoints the exact offer, then connects and stores its verified credential in one write', async () => {
    const f = fixture();
    await f.act(start);
    const write = vi.spyOn(f.opts.vault, 'write');
    const verify = vi.spyOn(f.opts.checks, 'verify');
    const result = await f.act(confirmAndSave);
    expect(result).toMatchObject({ connection: 'verified', connected: true, email: 'valid' });
    expect(write).toHaveBeenCalledTimes(2);
    const { offerRef, receiptRef } = f.confirmed;
    const checkpoint = write.mock.calls[0]![1];
    expect(checkpoint).toMatchObject({ revision: 2, EmailVerified: { offerRef }, connection: { receiptRef } });
    expect(checkpoint).not.toHaveProperty('connection.linked');
    expect(checkpoint).not.toHaveProperty('EmailVerified.held');
    expect(f.receipt).toHaveBeenCalledWith('signed.connection.receipt', expect.objectContaining({ offerRef, receiptRef }));
    expect(verify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'EmailVerified', offerRef, subject: f.opts.subject }));
    expect(write.mock.calls[1]![1]).toMatchObject({ revision: 3, connection: { linked: true, receiptRef },
      EmailVerified: { offerRef, held: { credential: 'private.credential.jwt' } } });
    for (const secret of [offerRef, receiptRef, start.email, confirmAndSave.code, 'private.credential.jwt'])
      expect(JSON.stringify(result)).not.toContain(secret);
    for (const retry of [confirmAndSave, connectAndSave]) expect(await f.act(retry)).toEqual(result);
    expect(write).toHaveBeenCalledTimes(2);
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.receipt).toHaveBeenCalledOnce();
    expect(f.offer).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it('uses the receipt and credential delivered with the confirmation, one proof, and checks both', async () => {
    const f = fixture();
    await f.act(start);
    const delivered = { receipt: 'delivered.connection.receipt', credential: 'delivered.credential.jwt' };
    f.confirm.mockResolvedValueOnce({ ...f.confirmed, delivered } as never);
    const read = vi.spyOn(f.opts.issuers, 'receipt');
    const verify = vi.spyOn(f.opts.checks, 'verify');
    const write = vi.spyOn(f.opts.vault, 'write');
    f.proof.mockClear();
    const result = await f.act(confirmAndSave);
    expect(result).toMatchObject({ connection: 'verified', connected: true, email: 'valid' });
    // One holder proof, for the confirmation. No separate receipt or offer read.
    expect(f.proof).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(f.offer).not.toHaveBeenCalled();
    const { offerRef, receiptRef } = f.confirmed;
    expect(f.receipt).toHaveBeenCalledWith(delivered.receipt, expect.objectContaining({ offerRef, receiptRef }));
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ credential: delivered.credential }), expect.objectContaining({ offerRef }));
    // One write, made after both documents verified, holds the references, the connection and the credential.
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![1]).toMatchObject({ connection: { linked: true, receiptRef }, EmailVerified: { offerRef, held: { credential: delivered.credential } } });
    expect(JSON.stringify(result)).not.toContain(delivered.credential);
  });


  it('writes delivered documents once after both verified, and only the references when one is refused', async () => {
    const delivered = { receipt: 'delivered.connection.receipt', credential: 'delivered.credential.jwt' };
    const run = async (mode: 'ok' | 'write-lost' | 'receipt-refused' | 'credential-refused') => {
      const f = fixture();
      await f.act(start);
      f.confirm.mockResolvedValueOnce({ ...f.confirmed, delivered } as never);
      const order: string[] = [];
      const inner = f.opts.vault.write.bind(f.opts.vault);
      const written: unknown[] = [];
      vi.spyOn(f.opts.vault, 'write').mockImplementation(async (type, record) => {
        order.push('write');
        written.push(structuredClone(record));
        if (mode === 'write-lost') throw Error('write lost');
        await inner(type, record);
      });
      f.receipt.mockImplementationOnce(async () => { order.push('receipt'); return mode !== 'receipt-refused'; });
      vi.spyOn(f.opts.checks, 'verify').mockImplementationOnce(async () => { order.push('verify'); return mode === 'credential-refused' ? 'revoked' : 'valid'; });
      const outcome = await f.act(confirmAndSave).then(() => 'saved', e => String(e.message));
      return { outcome, order, written, f };
    };
    const ok = await run('ok');
    expect(ok.outcome).toBe('saved');
    expect(ok.order.slice().sort()).toEqual(['receipt', 'verify', 'write']);
    expect(ok.order.at(-1)).toBe('write');
    // A lost write is never followed by a second, older one.
    const lost = await run('write-lost');
    expect(lost.outcome).toBe('write lost');
    expect(lost.order.filter(x => x === 'write')).toHaveLength(1);
    // A refused document leaves the references, and nothing that was not verified.
    for (const mode of ['receipt-refused', 'credential-refused'] as const) {
      const refused = await run(mode);
      expect(refused.outcome).toBe('credential_action_refused');
      expect(refused.order.at(-1)).toBe('write');
      expect(refused.written).toHaveLength(1);
      expect(refused.written[0]).toMatchObject({ connection: { receiptRef: refused.f.confirmed.receiptRef }, EmailVerified: { offerRef: refused.f.confirmed.offerRef } });
      expect(JSON.stringify(refused.written[0])).not.toContain(delivered.credential);
      expect(JSON.stringify(refused.written[0])).not.toContain('linked');
      expect(await refused.f.act({ action: 'status' })).toMatchObject({ connection: 'verified', connected: false, email: 'offered' });
    }
  });
  it('refuses a malformed delivery and saves nothing from a delivery that does not verify', async () => {
    for (const bad of [{ receipt: 'a.b.c' }, { receipt: 'a.b.c', credential: 'not a jwt' }, { receipt: 'a.b.c', credential: 'a.b.c', extra: 1 }]) {
      const f = fixture();
      await f.act(start);
      f.confirm.mockResolvedValueOnce({ ...f.confirmed, delivered: bad } as never);
      await expect(f.act(confirmAndSave)).rejects.toThrow();
      expect(f.view()).not.toHaveProperty('EmailVerified');
    }
    const f = fixture();
    await f.act(start);
    f.confirm.mockResolvedValueOnce({ ...f.confirmed, delivered: { receipt: 'a.b.c', credential: 'd.e.f' } } as never);
    f.receipt.mockResolvedValueOnce(false);
    await expect(f.act(confirmAndSave)).rejects.toThrow();
    expect(f.view()).not.toHaveProperty('EmailVerified.held');
    expect(f.view()).not.toHaveProperty('connection.linked');
  });

  it('recovers a saved offer after a failed receipt check without submitting the code again', async () => {
    const f = fixture();
    await f.act(start);
    f.receipt.mockResolvedValueOnce(false);
    await expect(f.act(confirmAndSave)).rejects.toThrow();
    expect(await f.act(confirmAndSave)).toMatchObject({ email: 'offered', connected: false });
    expect(f.offer).not.toHaveBeenCalled();
    const write = vi.spyOn(f.opts.vault, 'write');
    expect(await f.act(connectAndSave)).toMatchObject({ email: 'valid', connected: true });
    expect(write).toHaveBeenCalledOnce();
    expect(f.confirm).toHaveBeenCalledOnce();
  });

  it('recovers a lost vault acknowledgement without re-consuming or auto-accepting a saved offer', async () => {
    const f = fixture();
    await f.act(start);
    const persist = f.opts.vault.write;
    f.opts.vault.write = async (type, record) => {
      await persist(type, record);
      throw Error('acknowledgement lost');
    };
    await expect(f.act(confirmAndSave)).rejects.toThrow('acknowledgement lost');
    expect(await f.act(confirmAndSave)).toMatchObject({ email: 'offered', connected: false });
    expect(f.offer).not.toHaveBeenCalled();
    await expect(f.act(connectAndSave)).rejects.toThrow('acknowledgement lost');
    expect(await f.act(connectAndSave)).toMatchObject({ email: 'valid', connected: true });
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.receipt).toHaveBeenCalledOnce();
    expect(f.offer).toHaveBeenCalledOnce();
  });

  it('accepts an existing linked offer and leaves later disconnection alone until explicitly requested', async () => {
    const f = fixture();
    expect(await f.act({ action:'status' })).not.toHaveProperty('emailDisconnected');
    expect(await f.act(start)).not.toHaveProperty('emailDisconnected');
    expect(await f.act({ action: 'confirm', code: confirmAndSave.code })).not.toHaveProperty('emailDisconnected');
    expect(await f.act({ action: 'connect' })).toMatchObject({ email: 'offered', connected: true });
    expect(await f.act(connectAndSave)).toMatchObject({ email: 'valid', connected: true });
    expect((await f.act({ action: 'disconnect' })).emailDisconnected).toBe(true);
    const saved = f.view();
    for (const retry of [confirmAndSave, {action:'status'}, {action:'resume'}, {action:'accept', type:'EmailVerified'}] as const)
      expect(await f.act(retry)).toMatchObject({ email: 'valid', connected: false, emailDisconnected: true });
    expect(f.view()).toEqual(saved);
    const reconnected = await f.act(connectAndSave);
    expect(reconnected).toMatchObject({ email: 'valid', connected: true });
    expect(reconnected).not.toHaveProperty('emailDisconnected');
    expect(f.receipt).toHaveBeenCalledOnce();
    expect(f.offer).toHaveBeenCalledOnce();
  });

  it.each(['suspended','revoked','unknown'] as const)('refuses a %s offer and preserves a previously held credential', async status => {
    const f = fixture();
    const verify = vi.spyOn(f.opts.checks, 'verify');
    await f.act(start);
    verify.mockResolvedValueOnce(status);
    await expect(f.act(confirmAndSave)).rejects.toThrow();
    expect(await f.act({ action: 'status' })).toMatchObject({ email: 'offered', connected: false });
    expect(f.view()).not.toHaveProperty('EmailVerified.held');
    await f.act(connectAndSave);
    const held = f.view();
    verify.mockResolvedValue(status);
    for (const retry of [confirmAndSave, connectAndSave]) expect((await f.act(retry)).email).toBe(status);
    expect(f.view()).toEqual(held);
    await f.act({ action: 'disconnect' });
    await expect(f.act(connectAndSave)).rejects.toThrow();
    expect((await f.act({ action: 'status' })).connected).toBe(false);
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.offer).toHaveBeenCalledTimes(2);
  });

  it('cannot overwrite a concurrent decline or let a caller supply the offer', async () => {
    const f = fixture();
    await f.act(start);
    await expect(f.act({...confirmAndSave, offerRef: crypto.randomUUID()} as never)).rejects.toThrow();
    expect(f.confirm).not.toHaveBeenCalled();
    const write = f.opts.vault.write;
    f.opts.vault.write = async (type, next) => {
      const current = f.view() as {revision:number};
      if ((next as {revision:number}).revision !== current.revision+1) throw Error('holder record changed');
      await write(type,next);
    };
    f.opts.checks.verify = async () => {
      await f.act({ action: 'decline', type: 'EmailVerified' });
      return 'valid';
    };
    await expect(f.act(confirmAndSave)).rejects.toThrow('holder record changed');
    expect(await f.act(confirmAndSave)).toMatchObject({ email: 'declined', connected: false });
    await expect(f.act(connectAndSave)).rejects.toThrow();
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.offer).toHaveBeenCalledOnce();
  });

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
  it('checks expiry on status and cooldown replays, skipping only the post-save probe', async () => {
    const f = fixture();
    let now = 100;
    f.opts.now = () => now;
    const check = vi.spyOn(f.opts.checks, 'restartable');
    expect(await f.act(start)).toMatchObject({connection:'code'});
    expect(check).not.toHaveBeenCalled();
    await f.act({action:'status'});
    await f.act({action:'resend'});
    expect(check).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledOnce();
    now += 30_000;
    await f.act({action:'resend'});
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledTimes(2);
    check.mockResolvedValue(true);
    f.opts.checks.open = async () => ({holder:crypto.randomUUID(),request:crypto.randomUUID(),mailboxVersion:crypto.randomUUID()});
    expect(await f.act(restart)).not.toHaveProperty('emailRestartAvailable');
    expect(check).toHaveBeenCalledTimes(3); // authorization before restart, no redundant probe after it
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(await f.act({action:'status'})).toMatchObject({emailRestartAvailable:true});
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

// The estate's member credential (spec 465 §4).
describe('Home member credential', () => {
  const digest = (value: object) => '0x' + Buffer.from(JSON.stringify(value)).toString('hex').padEnd(64, '0').slice(-64);
  function joining() {
    const f = fixture();
    const { subject, estate, origin } = f.opts;
    const operationId = digest({ type: 'estate.member.v1', subject, estate, origin });
    const offerRef = 'b' + crypto.randomUUID().slice(1);
    const writes: any[] = [];
    const write = f.opts.vault.write;
    f.opts.vault.write = async (type, record) => { writes.push(structuredClone(record)); await write(type, record); };
    const member = vi.fn(async (_proof: string): Promise<{ state: 'recorded'; offerRef: string } | { state: 'pending' | 'refused' }> =>
      ({ state: 'recorded', offerRef }));
    const verify = vi.fn(async (): Promise<'valid' | 'unknown' | 'revoked'> => 'valid');
    f.opts.members = { digest };
    f.opts.issuers.member = member;
    f.opts.checks.verify = verify;
    f.offer.mockImplementation(async () => ({ type: 'EstateMember' as never, format: 'vc+jwt' as const, credential: 'private.member.jwt' }));
    return { ...f, operationId, offerRef, writes, member, verify };
  }

  it('issues, verifies and keeps the credential in one action, and does nothing once it is held', async () => {
    const f = joining();
    expect(await f.act({ action: 'status' })).toMatchObject({ member: 'none', memberOffered: true });
    expect(await f.act({ action: 'join' })).toMatchObject({ member: 'valid', memberOffered: true, email: 'none', name: 'none' });
    // The handle is saved before the first proof, then the offer, then the verified credential.
    expect(f.writes.map(w => [!!w.membership, w.EstateMember?.offerRef, !!w.EstateMember?.held])).toEqual([
      [true, undefined, false], [true, f.offerRef, false], [true, f.offerRef, true]]);
    const membership = f.writes[0].membership;
    expect(membership).toEqual({ operationId: f.operationId, holder: expect.stringMatching(/^[A-Za-z0-9_-]{22,128}$/) });
    expect(f.writes.every(w => JSON.stringify(w.membership) === JSON.stringify(membership))).toBe(true);
    const scope = { subject: f.opts.subject, estate: f.opts.estate, origin: f.opts.origin, audience: f.opts.audience };
    expect(f.proof.mock.calls).toEqual([
      [{ ...scope, purpose: 'estate.member', operation: 'member', reference: f.operationId, operationId: f.operationId }, membership],
      [{ ...scope, purpose: 'estate.member', operation: 'offer', reference: f.offerRef, operationId: f.operationId }, membership],
    ]);
    expect(f.member).toHaveBeenCalledExactlyOnceWith('presentation');
    // This estate, this origin and this agent are what the verifier is asked about. No name.
    expect(f.verify).toHaveBeenCalledWith({ type: 'EstateMember', format: 'vc+jwt', credential: 'private.member.jwt' },
      { ...scope, type: 'EstateMember', offerRef: f.offerRef });
    expect(f.view().EstateMember.held).toEqual({ type: 'EstateMember', format: 'vc+jwt', credential: 'private.member.jwt' });
    // Held: a later join writes nothing and asks no one. Standing is still rechecked for the view.
    f.proof.mockClear();
    const revision = f.view().revision;
    expect(await f.act({ action: 'join' })).toMatchObject({ member: 'valid' });
    f.verify.mockResolvedValueOnce('revoked');
    expect(await f.act({ action: 'join' })).toMatchObject({ member: 'revoked' });
    expect(f.view().revision).toBe(revision);
    expect(f.proof).not.toHaveBeenCalled();
    expect(f.member).toHaveBeenCalledOnce();
  });

  it('leaves the offer for accept when it cannot be verified yet, and resumes the same reservation', async () => {
    const f = joining();
    f.verify.mockResolvedValue('unknown');
    expect(await f.act({ action: 'join' })).toMatchObject({ member: 'offered' });
    expect(f.view().EstateMember).toEqual({ offerRef: f.offerRef });
    await expect(f.act({ action: 'accept', type: 'EstateMember' })).rejects.toThrow('credential_action_refused');
    expect(f.view().EstateMember).toEqual({ offerRef: f.offerRef });
    f.verify.mockResolvedValue('valid');
    expect(await f.act({ action: 'accept', type: 'EstateMember' })).toMatchObject({ member: 'valid' });
    expect(f.member).toHaveBeenCalledOnce();
    // A pending or failed issue keeps the handle, so the next proof meets the same reservation.
    const g = joining();
    g.member.mockResolvedValueOnce({ state: 'pending' }).mockRejectedValueOnce(Error('offline'));
    expect(await g.act({ action: 'join' })).toMatchObject({ member: 'none' });
    await expect(g.act({ action: 'join' })).rejects.toThrow();
    expect(await g.act({ action: 'join' })).toMatchObject({ member: 'valid' });
    expect(new Set(g.proof.mock.calls.map(([, m]) => JSON.stringify(m))).size).toBe(1);
    expect(g.writes.filter(w => w.membership && !w.EstateMember)).toHaveLength(1);
    // A decline is kept. Join does not undo it.
    const h = joining();
    h.verify.mockResolvedValue('unknown');
    await h.act({ action: 'join' });
    expect(await h.act({ action: 'decline', type: 'EstateMember' })).toMatchObject({ member: 'declined' });
    expect(await h.act({ action: 'join' })).toMatchObject({ member: 'declined' });
    expect(h.member).toHaveBeenCalledOnce();
  });

  it('recomputes the operation, and refuses a stored one, a refusal and a reference of another type', async () => {
    let f = joining();
    await f.act({ action: 'status' });
    // A stored membership whose operation is not this scope's digest is never signed over.
    const tampered = { type: 'ap.home-federated-credentials.v1', revision: 1, subject: f.opts.subject, estate: f.opts.estate,
      audience: f.opts.audience, origin: f.opts.origin };
    for (const membership of [{ operationId: '0x' + '4'.repeat(64), holder: crypto.randomUUID() },
      { operationId: f.operationId, holder: f.operationId }, { operationId: f.operationId, holder: crypto.randomUUID(), name: 'sample.me' }]) {
      f = joining();
      await f.opts.vault.write('credential.federated:home', { ...tampered, membership });
      await expect(f.act({ action: 'join' })).rejects.toThrow('credential_action_refused');
      expect(f.proof).not.toHaveBeenCalled();
      expect(f.member).not.toHaveBeenCalled();
    }
    for (const result of [{ state: 'refused' as const }, { state: 'recorded' as const, offerRef: 'a' + crypto.randomUUID().slice(1) },
      { state: 'recorded' as const, offerRef: f.operationId }]) {
      f = joining();
      f.member.mockResolvedValue(result);
      await expect(f.act({ action: 'join' })).rejects.toThrow('credential_action_refused');
      expect(f.view().EstateMember).toBeUndefined();
    }
    // A credential of another type is not kept as a member credential.
    f = joining();
    f.offer.mockImplementation(async () => ({ type: 'NameRegistered' as never, format: 'vc+jwt' as const, credential: 'private.name.jwt' }));
    expect(await f.act({ action: 'join' })).toMatchObject({ member: 'offered' });
    expect(f.verify).not.toHaveBeenCalled();
    await expect(f.act({ action: 'join', extra: 1 } as never)).rejects.toThrow();
  });

  it('answers unchanged where the estate does not offer the type', async () => {
    const f = fixture();
    const member = vi.fn();
    f.opts.issuers.member = member;
    const before = await f.act({ action: 'status' });
    expect(before).toMatchObject({ member: 'none' });
    expect(before).not.toHaveProperty('memberOffered');
    expect(await f.act({ action: 'join' })).toEqual(before);
    expect(f.view()).toBeNull();
    await expect(f.act({ action: 'accept', type: 'EstateMember' })).rejects.toThrow();
    await expect(f.act({ action: 'decline', type: 'EstateMember' })).rejects.toThrow();
    expect(member).not.toHaveBeenCalled();
    expect(f.proof).not.toHaveBeenCalled();
  });
});
