// Home's bindings for the naming station (ap-federation spec 464). A name
// proof is made only by the naming holder under a one-use consent, and goes
// only to the naming issuer. The Home session token goes to neither.
import { expect, it, vi } from 'vitest';
import { federatedHome, type FederatedHomeEnv } from '../src/federated-home-bindings';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { enrolmentIds, type RegistrationWire } from '../src/federated-credentials';

const hex = (c: string, n = 64) => '0x' + c.repeat(n);
const scope = { subject: 'eip155:333:' + hex('2', 40), estate: 'estate-one', origin: 'https://home.example' };
const audience = hex('1', 40), emailIssuer = hex('9', 40), nameIssuer = hex('3', 40);
const session = 'home-session-token';
const registration: RegistrationWire = {
  name: 'sample.me', registry: hex('4', 40), chainId: 41, owner: hex('2', 40), epoch: '0', blockNumber: '9', blockHash: hex('a'),
  transactionHash: hex('b'), logIndex: 5,
  origin: { originChainId: 333, credits: hex('c', 40), bridge: hex('d', 40), originTx: hex('e'), originBlockNumber: '7',
    originBlockHash: hex('f'), paidLogIndex: 4, message: hex('8') },
};
const ids = enrolmentIds(credentialDigestOf, registration);

// The naming issuer's public profile, and the member type it also issues (spec 465 §4).
const shared = { account: 'eip155:41:' + nameIssuer, did: 'did:web:names.example:a:' + nameIssuer, keyId: 'issue',
  publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) },
  revocationList: 'https://names.example/status/revocation', suspensionList: 'https://names.example/status/suspension' };
const nameProfile = { ...shared, typeId: 'https://names.example/NameRegistered' };
const memberProfile = { ...shared, typeId: 'https://names.example/EstateMember' };
const memberId = credentialDigestOf({ type: 'estate.member.v1', ...scope });

function setup(change: { locate?: Response; enrol?: Response; member?: object | null; joined?: () => Response } = {}) {
  let data: unknown = null;
  const unused = vi.fn(async (): Promise<Response> => { throw Error('unexpected request'); });
  const holderCalls: { session: string; scope: Record<string, unknown> }[] = [];
  const issuerCalls: { path: string; body: Record<string, unknown> }[] = [];
  const offerRef = 'a' + crypto.randomUUID();
  const memberRef = 'b' + crypto.randomUUID().slice(1);
  const saved: unknown[] = [];
  const consent = vi.fn(async (_intent: object, _enrolled?: object) => 'home.' + hex('2', 40) + '.' + crypto.randomUUID());
  const env: FederatedHomeEnv = {
    FEDERATED_CREDENTIALS_PROFILE: JSON.stringify({ audience, profiles: {
      EmailVerified: { account: 'eip155:41:' + emailIssuer, typeId: 'https://mail.example/EmailVerified' },
      NameRegistered: change.member === undefined ? { account: 'eip155:41:' + nameIssuer } : nameProfile,
      ...(change.member ? { EstateMember: change.member } : {}) } }),
    FEDERATED_HOLDER: { fetch: unused }, FEDERATED_ISSUERS: { fetch: unused },
    FEDERATED_RECEIPTS: { fetch: unused }, FEDERATED_TRUST: { fetch: unused },
    FEDERATED_NAME_HOLDER: { async fetch(request) {
      expect(new URL(request.url).pathname).toBe('/proof');
      holderCalls.push(await request.json() as typeof holderCalls[number]);
      saved.push(structuredClone(data));
      return Response.json({ proof: 'proof-' + holderCalls.length });
    } },
    FEDERATED_NAME_ISSUERS: { async fetch(request) {
      const path = new URL(request.url).pathname, body = await request.json() as Record<string, unknown>;
      issuerCalls.push({ path, body });
      if (path === '/locate-name') return change.locate ?? Response.json({ state: 'located', registration });
      if (path === '/enrol-name') return change.enrol ?? Response.json({ state: 'enrolled', operationId: ids.operationId });
      if (path === '/registered') return Response.json({ state: 'recorded', offerRef });
      if (path === '/member') return change.joined?.() ?? Response.json({ state: 'recorded', offerRef: memberRef });
      if (path === '/offer') return Response.json({ type: 'EstateMember', format: 'vc+jwt', credential: 'private.member.jwt' });
      throw Error('unexpected request');
    } },
  };
  const vault = { read: async () => structuredClone(data), write: async (_: string, r: unknown) => { data = structuredClone(r); } };
  const home = (e = env, ask: typeof consent | null = consent) => federatedHome(e, scope, session, vault, Date.now, ask ?? undefined);
  return { env, home, consent, holderCalls, issuerCalls, unused, offerRef, memberRef, saved, record: () => structuredClone(data) as Record<string, any> };
}

it('makes the naming issuer ready with the public audience alone, and says nothing when it cannot', async () => {
  const f = setup();
  const asked: Request[] = [];
  f.env.FEDERATED_NAME_ISSUERS = { async fetch(request) { asked.push(request); throw Error('older issuer'); } };
  await expect(f.home().warmName()).resolves.toBeUndefined();
  expect(asked.map(r => [r.url, r.method, r.body, [...r.headers]])).toEqual([
    ['https://issuers.internal/prepare-name', 'POST', null, [['x-ap-audience', audience]]]]);
  expect(f.consent).not.toHaveBeenCalled();
  expect(f.holderCalls).toEqual([]);
  // A Home that enrols no owned name asks nobody.
  const { FEDERATED_NAME_HOLDER: _h, FEDERATED_NAME_ISSUERS: _i, ...plain } = f.env;
  await f.home(plain).warmName();
  expect(asked).toHaveLength(1);
});

it('enrols an owned name through the naming holder and issuer only', async () => {
  const f = setup();
  const view = await f.home().act({ action: 'enrol', name: 'sample.me' });
  // This fixture's offer is another type's credential: it is read, refused, and the name stays offered.
  expect(view).toMatchObject({ name: 'offered', nameEnrolment: true, enrolment: { name: 'sample.me', state: 'recorded' } });
  expect(f.issuerCalls.map(c => c.path)).toEqual(['/locate-name', '/enrol-name', '/registered', '/offer']);
  expect(f.issuerCalls[0]!.body).toEqual({ name: 'sample.me', subject: scope.subject });
  expect(f.issuerCalls[1]!.body).toEqual({ proof: 'proof-1', registration });
  expect(f.issuerCalls[2]!.body).toEqual({ proof: 'proof-2', operationId: ids.operationId });
  // Three consents, each for one exact intent with the recorded enrolment.
  const enrolled = { ...ids, name: 'sample.me', holder: f.record().enrolment.holder };
  expect(f.consent.mock.calls.map(([intent, e]) => [(intent as any).action, (intent as any).operationId, e])).toEqual([
    [{ issuer: nameIssuer, purpose: 'name.register', operation: 'enrol', reference: ids.operationId }, ids.operationId, enrolled],
    [{ issuer: nameIssuer, purpose: 'name.register', operation: 'registered', reference: ids.operationId }, ids.operationId, enrolled],
    [{ issuer: nameIssuer, purpose: 'name.register', operation: 'offer', reference: f.offerRef }, ids.operationId, enrolled],
  ]);
  // Each handle is used once, and the Home session token never leaves.
  const handles = await Promise.all(f.consent.mock.results.map(r => r.value));
  expect(f.holderCalls.map(c => c.session)).toEqual(handles);
  expect(new Set(handles).size).toBe(3);
  expect(JSON.stringify([f.holderCalls, f.issuerCalls])).not.toContain(session);
  expect(f.holderCalls[0]!.scope).toEqual({ ...scope, audience, operation: 'enrol', reference: ids.operationId,
    purpose: 'name.register', operationId: ids.operationId });
  expect(f.unused).not.toHaveBeenCalled();
});

it('asks the issuer to stand by only for a name paid for a moment ago (L44)', async () => {
  for (const justClaimed of [true, undefined] as const) {
    const f = setup();
    await f.home().act({ action: 'enrol', name: 'sample.me', ...(justClaimed ? { justClaimed } : {}) });
    expect(f.issuerCalls.filter(c => c.path === '/locate-name').map(c => c.body)).toEqual([
      { name: 'sample.me', subject: scope.subject, ...(justClaimed ? { standBy: true } : {}) }]);
  }
  await expect(setup().home().act({ action: 'enrol', name: 'sample.me', justClaimed: false } as never)).rejects.toThrow();
});

it('reports a name the person does not own, and a considered refusal, without guessing', async () => {
  let f = setup({ locate: Response.json({ state: 'unknown' }, { status: 404 }) });
  await expect(f.home().act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow('name_not_owned');
  expect(f.consent).not.toHaveBeenCalled();
  expect(f.record()).toBeNull();
  f = setup({ enrol: Response.json({ state: 'refused' }, { status: 403 }) });
  expect(await f.home().act({ action: 'enrol', name: 'sample.me' })).toMatchObject({ name: 'none', enrolment: { state: 'refused' } });
  expect(f.issuerCalls.map(c => c.path)).toEqual(['/locate-name', '/enrol-name']);
  for (const bad of [new Response('down', { status: 503 }), Response.json({ state: 'enrolled' }, { status: 403 }),
    Response.json({ state: 'refused' })]) {
    f = setup({ enrol: bad });
    await expect(f.home().act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow();
    expect(f.record().enrolment.state).toBe('located');
  }
  for (const bad of [new Response('down', { status: 500 }), Response.json({ state: 'located' }),
    Response.json({ state: 'located', registration, extra: 1 })]) {
    f = setup({ locate: bad });
    await expect(f.home().act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow();
    expect(f.record()).toBeNull();
  }
});

it('installs only as a complete, separate pair with a consent port', async () => {
  const f = setup();
  const { FEDERATED_NAME_HOLDER: holder, FEDERATED_NAME_ISSUERS: issuers, ...email } = f.env;
  for (const bad of [
    { ...email, FEDERATED_NAME_HOLDER: holder }, { ...email, FEDERATED_NAME_ISSUERS: issuers },
    { ...email, FEDERATED_NAME_HOLDER: holder, FEDERATED_NAME_ISSUERS: holder },
    { ...email, FEDERATED_NAME_HOLDER: email.FEDERATED_HOLDER, FEDERATED_NAME_ISSUERS: issuers },
    { ...email, FEDERATED_NAME_HOLDER: holder, FEDERATED_NAME_ISSUERS: email.FEDERATED_ISSUERS },
    { ...f.env, FEDERATED_CREDENTIALS_PROFILE: JSON.stringify({ audience, profiles: { EmailVerified: { account: 'eip155:41:' + emailIssuer } } }) },
  ].entries()) expect(() => f.home(bad[1]), 'case ' + bad[0]).toThrow('incomplete_name_bindings');
  expect(() => f.home(f.env, null)).toThrow('incomplete_name_bindings');
  // Without the pair the Home offers no enrolment and refuses the action.
  const plain = f.home(email);
  expect(await plain.act({ action: 'status' })).not.toHaveProperty('nameEnrolment');
  await expect(plain.act({ action: 'enrol', name: 'sample.me' })).rejects.toThrow();
  expect(f.issuerCalls).toEqual([]);
});

it('joins through the naming holder and issuer, saving the membership before the first proof', async () => {
  const f = setup({ member: memberProfile });
  const view = await f.home().act({ action: 'join' });
  // The trust reader is not answering here, so the offer is kept as offered for `accept`.
  expect(view).toMatchObject({ member: 'offered', memberOffered: true, email: 'none', name: 'none' });
  const membership = { operationId: memberId, holder: f.record().membership.holder };
  expect(membership.holder).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
  expect(f.record().EstateMember).toEqual({ offerRef: f.memberRef });
  expect(f.issuerCalls).toEqual([{ path: '/member', body: { proof: 'proof-1' } },
    { path: '/offer', body: { proof: 'proof-2', offerRef: f.memberRef } }]);
  // The handle was in the vault when the first proof was asked for, and never changed.
  expect((f.saved[0] as any).membership).toEqual(membership);
  expect((f.saved[0] as any).EstateMember).toBeUndefined();
  expect(f.consent.mock.calls.map(([intent, m]) => [(intent as any).action, (intent as any).operationId, m])).toEqual([
    [{ issuer: nameIssuer, purpose: 'estate.member', operation: 'member', reference: memberId }, memberId, membership],
    [{ issuer: nameIssuer, purpose: 'estate.member', operation: 'offer', reference: f.memberRef }, memberId, membership],
  ]);
  expect(f.holderCalls[0]!.scope).toEqual({ ...scope, audience, operation: 'member', reference: memberId,
    purpose: 'estate.member', operationId: memberId });
  const handles = await Promise.all(f.consent.mock.results.map(r => r.value));
  expect(f.holderCalls.map(c => c.session)).toEqual(handles);
  expect(JSON.stringify([f.holderCalls, f.issuerCalls])).not.toContain(session);
  // The member credential never travels the email issuer, holder or receipts bindings.
  expect(f.unused.mock.calls.every(([request]) => new URL((request as Request).url).hostname === 'trust.internal')).toBe(true);
  // A retry resumes from the saved offer: no second reservation, the same handle.
  await f.home().act({ action: 'join' });
  expect(f.issuerCalls.filter(c => c.path === '/member')).toHaveLength(1);
  expect(f.record().membership).toEqual(membership);
});

it('resumes a pending membership under the same handle and refuses a reference of another type', async () => {
  let f = setup({ member: memberProfile, joined: () => Response.json({ state: 'pending' }) });
  expect(await f.home().act({ action: 'join' })).toMatchObject({ member: 'none', memberOffered: true });
  const first = f.record().membership;
  expect(await f.home().act({ action: 'join' })).toMatchObject({ member: 'none' });
  expect(f.record().membership).toEqual(first);
  expect(f.issuerCalls.map(c => c.path)).toEqual(['/member', '/member']);
  const other = f.offerRef;
  for (const joined of [() => Response.json({ state: 'recorded', offerRef: other }), () => Response.json({ state: 'refused' }),
    () => new Response('down', { status: 503 })]) {
    f = setup({ member: memberProfile, joined });
    await expect(f.home().act({ action: 'join' })).rejects.toThrow();
    expect(f.record().EstateMember).toBeUndefined();
    expect(f.record().membership.operationId).toBe(memberId);
  }
});

it('does not offer the member type without its profile, and installs it only as the naming issuer’s second type', async () => {
  // Absent: `join` reads and answers, writes nothing and asks no one.
  for (const f of [setup(), setup({ member: null })]) {
    const before = await f.home().act({ action: 'status' });
    const view = await f.home().act({ action: 'join' });
    expect(view).toEqual(before);
    expect(view).toMatchObject({ member: 'none' });
    expect(view).not.toHaveProperty('memberOffered');
    await expect(f.home().act({ action: 'accept', type: 'EstateMember' })).rejects.toThrow();
    expect(f.record()).toBeNull();
    expect(f.consent).not.toHaveBeenCalled();
    expect(f.issuerCalls).toEqual([]);
  }
  for (const member of [
    { ...memberProfile, account: 'eip155:41:' + hex('7', 40) }, { ...memberProfile, did: 'did:web:other.example:a:' + nameIssuer },
    { ...memberProfile, keyId: 'other' }, { ...memberProfile, publicKeyJwk: { ...shared.publicKeyJwk, x: 'z'.repeat(43) } },
    { ...memberProfile, revocationList: 'https://names.example/status/member' },
    { ...memberProfile, suspensionList: undefined }, { ...memberProfile, typeId: nameProfile.typeId },
  ]) expect(() => setup({ member }).home()).toThrow('incomplete_member_bindings');
  const f = setup({ member: memberProfile });
  expect(() => f.home(f.env, null)).toThrow();
  const { FEDERATED_NAME_HOLDER: _h, FEDERATED_NAME_ISSUERS: _i, ...email } = f.env;
  expect(() => f.home(email)).toThrow('incomplete_member_bindings');
});

it('allows an existing-name enrolment with estate email only and refuses all federated email and purchase actions', async () => {
  const f = setup();
  const { FEDERATED_HOLDER, FEDERATED_ISSUERS, FEDERATED_RECEIPTS, ...names } = f.env;
  names.FEDERATED_CREDENTIALS_PROFILE = JSON.stringify({ audience, profiles: { NameRegistered: nameProfile } });
  const home = f.home(names);
  expect(await home.act({ action:'status' })).toMatchObject({ nameEnrolment:true });
  await home.warm();
  await expect(home.act({action:'send', email:'person@example.test'})).rejects.toThrow('credential_action_refused');
  await expect(home.act({action:'quote', name:'sample.me'})).rejects.toThrow('credential_action_refused');
  expect(f.consent).not.toHaveBeenCalled();
  expect(await home.act({action:'enrol',name:'sample.me'})).toMatchObject({enrolment:{name:'sample.me',state:'recorded'}});
  expect(f.issuerCalls.map(c=>c.path)).toEqual(['/locate-name','/enrol-name','/registered','/offer']);
  for (const invalid of [{FEDERATED_HOLDER},{FEDERATED_ISSUERS},{FEDERATED_RECEIPTS},{FEDERATED_PROTECTED_NAMING:'true'}])
    expect(()=>f.home({...names,...invalid})).toThrow('incomplete_name_bindings');
});
