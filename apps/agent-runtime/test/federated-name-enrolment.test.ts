// The journey for a name the person already owns (ap-federation spec 464):
// locate, record, enrol, registered, collect, in one request. Each step is saved before the issuer is asked for it.
import { expect, it, vi } from 'vitest';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { createHomeCredentialJourney, credentialEnd, enrolmentIds, registrationWire, type JourneyOptions, type RegistrationWire } from '../src/federated-credentials';

const hex = (c: string, n = 64) => '0x' + c.repeat(n);
const subject = 'eip155:333:' + hex('2', 40);
const registration: RegistrationWire = {
  name: 'sample.me', registry: hex('4', 40), chainId: 41, owner: hex('2', 40), epoch: '0', blockNumber: '9', blockHash: hex('a'),
  transactionHash: hex('b'), logIndex: 5,
  origin: { originChainId: 333, credits: hex('c', 40), bridge: hex('d', 40), originTx: hex('e'), originBlockNumber: '7',
    originBlockHash: hex('f'), paidLogIndex: 4, message: hex('8') },
};
function fixture() {
  let data: unknown = null;
  const writes: unknown[] = [];
  const offerRef = 'a' + crypto.randomUUID();
  const locate = vi.fn(async (): Promise<unknown | null> => structuredClone(registration));
  const enrol = vi.fn(async () => ({ state: 'enrolled' as 'enrolled' | 'refused' }));
  const registered = vi.fn(async (): Promise<{ state: 'recorded'; offerRef: string; delivered?: { credential: string } } | { state: 'pending' | 'refused' }> => ({ state: 'recorded', offerRef }));
  const proof = vi.fn(async (cmd, enrolled) => JSON.stringify({ cmd, enrolled }));
  const offer = vi.fn(async () => ({ type: 'NameRegistered' as const, format: 'vc+jwt' as const, credential: 'private.name.jwt' }));
  const verify = vi.fn(async () => 'valid' as const);
  const unused = async (): Promise<never> => { throw Error('unused'); };
  const opts: JourneyOptions<string> = {
    estate: 'estate-one', audience: hex('1', 40), origin: 'https://home.example', subject,
    vault: { read: async () => structuredClone(data), write: async (_, r) => { data = structuredClone(r); writes.push(structuredClone(r)); } },
    checks: { open: unused, restartable: async () => false, proof, verify, receipt: unused },
    issuers: { send: unused, confirm: unused, resume: unused, receipt: unused, offer, registered },
    enrolments: { locate, enrol, digest: credentialDigestOf },
  };
  const act = (input: Parameters<ReturnType<typeof createHomeCredentialJourney>['act']>[0]) => createHomeCredentialJourney(opts).act(input);
  return { opts, act, locate, enrol, registered, proof, offer, verify, offerRef, writes, record: () => structuredClone(data) as Record<string, any> };
}
const ids = enrolmentIds(credentialDigestOf, registration);

it('takes an owned name from location to a saved credential, one proof per issuer call', async () => {
  const f = fixture();
  expect(await f.act({ action: 'status' })).toMatchObject({ name: 'none', nameEnrolment: true });
  const view = await f.act({ action: 'enrol', name: 'sample.me' });
  expect(view).toMatchObject({ name: 'valid', enrolment: { name: 'sample.me', state: 'recorded' } });
  expect(JSON.stringify(view)).not.toContain(ids.operationId);
  // located → enrolled → offer recorded → credential held: four checkpoints, in that order.
  expect(f.writes.map((w: any) => [w.enrolment.state, !!w.NameRegistered, !!w.NameRegistered?.held])).toEqual([
    ['located', false, false], ['enrolled', false, false], ['enrolled', true, false], ['enrolled', true, true]]);
  const held = f.record().enrolment;
  expect(held).toMatchObject({ ...ids, name: 'sample.me', registration });
  expect(held.holder).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const enrolled = { ...ids, name: 'sample.me', holder: held.holder };
  expect(f.proof.mock.calls.map(([cmd, e]) => [cmd.operation, cmd.purpose, cmd.operationId, cmd.reference, e])).toEqual([
    ['enrol', 'name.register', ids.operationId, ids.operationId, enrolled],
    ['registered', 'name.register', ids.operationId, ids.operationId, enrolled],
    ['offer', 'name.register', ids.operationId, f.offerRef, enrolled],
  ]);
  expect(f.enrol).toHaveBeenCalledWith(expect.stringContaining('"operation":"enrol"'), registration);
  expect(f.registered).toHaveBeenCalledWith(expect.stringContaining('"operation":"registered"'), ids.operationId);

  // The offer is read under its own proof and verified for this name.
  expect(f.proof.mock.calls[2]![0]).toMatchObject({ operation: 'offer', reference: f.offerRef, operationId: ids.operationId });
  expect(f.verify).toHaveBeenCalledWith(expect.objectContaining({ credential: 'private.name.jwt' }),
    expect.objectContaining({ type: 'NameRegistered', operationId: ids.operationId, name: 'sample.me', offerRef: f.offerRef, subject }));
  // A repeat changes nothing. Only the public lookup, made while the vault is read, is asked again.
  const calls = [f.enrol, f.registered, f.offer, f.proof].map(m => m.mock.calls.length), written = f.writes.length;
  await f.act({ action: 'enrol', name: 'sample.me' });
  expect([f.enrol, f.registered, f.offer, f.proof].map(m => m.mock.calls.length)).toEqual(calls);
  expect(f.writes.length).toBe(written);
});

it('asks the issuer nothing before the registration is saved, and nothing at all when the save fails', async () => {
  const f = fixture(), write = f.opts.vault.write;
  const order: string[] = [];
  f.opts.vault.write = async (k, v) => { await new Promise(r => setTimeout(r, 5)); await write(k, v); order.push('saved'); };
  f.enrol.mockImplementation(async () => { order.push('enrol'); return { state: 'enrolled' }; });
  f.registered.mockImplementation(async () => { order.push('registered'); return { state: 'recorded', offerRef: f.offerRef }; });
  await f.act({ action: 'enrol', name: 'sample.me' });
  // The first save is before anything is asked. `enrolled` is a note: it is saved while the issuer works, and the
  // issuer's answer is not used before that save is done.
  expect(order).toEqual(['saved', 'enrol', 'registered', 'saved', 'saved', 'saved']);
  const g = fixture();
  g.opts.vault.write = async () => { throw Error('vault down'); };
  await expect(g.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow('vault down');
  expect(g.enrol).not.toHaveBeenCalled();
  expect(g.registered).not.toHaveBeenCalled();
});

it('keeps the credential the issuer returned with the registration, checked as a collected one is', async () => {
  const f = fixture();
  f.registered.mockResolvedValueOnce({ state: 'recorded', offerRef: f.offerRef, delivered: { credential: 'aa.bb.cc' } });
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'valid' });
  expect(f.offer).not.toHaveBeenCalled();
  expect(f.proof).toHaveBeenCalledTimes(2);
  expect(f.verify).toHaveBeenCalledWith(expect.objectContaining({ credential: 'aa.bb.cc' }),
    expect.objectContaining({ type: 'NameRegistered', name: 'sample.me', offerRef: f.offerRef, subject }));
  expect(f.record().NameRegistered.held.credential).toBe('aa.bb.cc');
});

it('never keeps a returned credential that does not verify, and refuses a malformed one', async () => {
  const f = fixture();
  f.registered.mockResolvedValueOnce({ state: 'recorded', offerRef: f.offerRef, delivered: { credential: 'aa.bb.cc' } });
  f.verify.mockResolvedValue('unknown' as never);
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'offered' });
  expect(f.record().NameRegistered.held).toBeUndefined();
  for (const delivered of [{ credential: 'nonsense' }, { credential: 'aa.bb.cc', extra: 1 }, null]) {
    const g = fixture();
    g.registered.mockResolvedValueOnce({ state: 'recorded', offerRef: g.offerRef, delivered } as never);
    await expect(g.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow();
    expect(g.record().NameRegistered).toBeUndefined();
  }
});

it('enrols the same registration again when the note was lost, under the same holder', async () => {
  const f = fixture(), write = f.opts.vault.write;
  let n = 0;
  f.opts.vault.write = async (k, v) => { if (++n === 2) throw Error('vault down'); await write(k, v); };
  await expect(f.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow('vault down');
  const { holder, state } = f.record().enrolment;
  expect(state).toBe('located');
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'valid' });
  expect(f.record().enrolment.holder).toBe(holder);
  expect(f.enrol).toHaveBeenCalledTimes(2);
});

it('stays offered when the credential does not verify yet, and accept finishes it', async () => {
  const f = fixture();
  f.verify.mockResolvedValueOnce('unknown' as never);
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'offered', enrolment: { state: 'recorded' } });
  expect(f.record().NameRegistered.held).toBeUndefined();
  expect(await f.act({ action: 'accept', type: 'NameRegistered' })).toMatchObject({ name: 'valid' });
});

it('resumes after an interruption without repeating a finished step', async () => {
  const f = fixture();
  f.enrol.mockRejectedValueOnce(Error('offline'));
  await expect(f.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow();
  expect(f.record().enrolment.state).toBe('located');
  const holder = f.record().enrolment.holder;
  f.registered.mockResolvedValueOnce({ state: 'pending' });
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'none', enrolment: { state: 'pending' } });
  expect(f.record().enrolment).toMatchObject({ state: 'enrolled', holder });
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'valid' });
  expect(f.record().enrolment.holder).toBe(holder);
  expect(f.enrol).toHaveBeenCalledTimes(2);
  expect(f.registered).toHaveBeenCalledTimes(2);
});

it('refuses a name the person does not own, a wrong answer, and a second name once enrolled', async () => {
  let f = fixture();
  f.locate.mockResolvedValueOnce(null);
  await expect(f.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow('name_not_owned');
  expect(f.record()).toBeNull();
  for (const wrong of [{ name: 'other.me' }, { owner: hex('9', 40) }, { extra: 1 }, { epoch: 0 },
    { origin: { ...registration.origin, originChainId: 334 } }, { origin: { ...registration.origin, message: hex('0') } }]) {
    f = fixture();
    f.locate.mockResolvedValueOnce({ ...registration, ...wrong });
    await expect(f.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow('credential_action_refused');
    expect(f.record()).toBeNull();
    expect(f.proof).not.toHaveBeenCalled();
  }
  for (const name of ['Sample.me', 'sample.org', 'a..me', 7]) await expect(fixture().act({ action: 'enrol', name } as never)).rejects.toThrow();
  f = fixture();
  delete f.opts.enrolments;
  await expect(f.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow();
  expect(await f.act({ action: 'status' })).not.toHaveProperty('nameEnrolment');

  f = fixture();
  f.registered.mockResolvedValueOnce({ state: 'pending' });
  await f.act({ action: 'enrol', name: 'sample.me' });
  await expect(f.act({ action: 'enrol', name: 'other.me' })).rejects.toThrow();
  expect(f.record().enrolment.name).toBe('sample.me');
});

// The issuer's reservation names the first proof's holder handle. A retry of the
// same registration that drew a new handle could never be finished by the issuer.
it('lets a refused enrolment be tried again, with the same holder handle for the same registration', async () => {
  const f = fixture();
  f.enrol.mockResolvedValueOnce({ state: 'refused' });
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'none', enrolment: { state: 'refused' } });
  expect(f.registered).not.toHaveBeenCalled();
  const first = f.record().enrolment.holder;
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'valid' });
  expect(f.locate).toHaveBeenCalledTimes(2);
  expect(f.record().enrolment.holder).toBe(first);
});

it('computes the same ids as the issuer for the same coordinates', () => {
  // ap-federation packages/federated-email `nameEnrolment`, with bigints as decimal strings.
  expect(ids).toEqual({
    operationId: credentialDigestOf({ type: 'name.enrolment.v1',
      commons: { chainId: 41, registry: hex('4', 40), transactionHash: hex('b'), logIndex: 5 },
      origin: { chainId: 333, transactionHash: hex('e'), paidLogIndex: 4 } }),
    quoteDigest: credentialDigestOf({ type: 'name.enrolment.quote.v1', name: 'sample.me', owner: hex('2', 40), epoch: '0', message: hex('8') }),
  });
  // The issuer package's own answer for these coordinates, recorded 2026-12-24.
  expect(ids).toEqual({ operationId: '0x0fa4bd08efa0469feff1bb177cb99591318aa1e048771889fc22daa5139d0ccd',
    quoteDigest: '0xa420766d74288e6dcb6bcc83cc2825d2a792e7a3f373c76f1e29af4459856ef3' });
  expect(registrationWire(registration, 'sample.me', subject)).toEqual(registration);
});

it('shows when a verified credential ends, as a date read from the credential, and nothing for one it cannot read', async () => {
  const jwt = (claims: object) => 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s';
  expect(credentialEnd(jwt({ validUntil: '2027-01-24T00:00:00.000Z', credentialSubject: { name: 'sample.me' } }))).toBe('2027-01-24T00:00:00.000Z');
  expect(credentialEnd(jwt({ exp: 1_800_000_000 }))).toBe('2027-01-15T08:00:00.000Z');
  for (const unreadable of [undefined, '', 'private.name.jwt', jwt({}), jwt({ validUntil: 'soon' }), jwt({ exp: '1800000000' }), 'a.b']) expect(credentialEnd(unreadable)).toBeUndefined();
  // The view carries the date only for a credential that verified in this read.
  const f = fixture();
  f.offer.mockResolvedValue({ type: 'NameRegistered', format: 'vc+jwt', credential: jwt({ validUntil: '2027-01-24T00:00:00.000Z' }) });
  f.verify.mockResolvedValueOnce('unknown' as never);
  expect(await f.act({ action: 'enrol', name: 'sample.me' })).not.toHaveProperty('nameValidUntil');
  expect(await f.act({ action: 'accept', type: 'NameRegistered' })).toMatchObject({ name: 'valid', nameValidUntil: '2027-01-24T00:00:00.000Z' });
  f.verify.mockResolvedValue('unknown' as never);
  expect(await f.act({ action: 'status' })).not.toHaveProperty('nameValidUntil');
});
