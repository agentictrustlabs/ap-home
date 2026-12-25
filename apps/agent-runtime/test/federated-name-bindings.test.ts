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

function setup(change: { locate?: Response; enrol?: Response } = {}) {
  let data: unknown = null;
  const unused = vi.fn(async (): Promise<Response> => { throw Error('unexpected request'); });
  const holderCalls: { session: string; scope: Record<string, unknown> }[] = [];
  const issuerCalls: { path: string; body: Record<string, unknown> }[] = [];
  const offerRef = 'a' + crypto.randomUUID();
  const consent = vi.fn(async (_intent: object, _enrolled?: object) => 'home.' + hex('2', 40) + '.' + crypto.randomUUID());
  const env: FederatedHomeEnv = {
    FEDERATED_CREDENTIALS_PROFILE: JSON.stringify({ audience, profiles: {
      EmailVerified: { account: 'eip155:41:' + emailIssuer }, NameRegistered: { account: 'eip155:41:' + nameIssuer } } }),
    FEDERATED_HOLDER: { fetch: unused }, FEDERATED_ISSUERS: { fetch: unused },
    FEDERATED_RECEIPTS: { fetch: unused }, FEDERATED_TRUST: { fetch: unused },
    FEDERATED_NAME_HOLDER: { async fetch(request) {
      expect(new URL(request.url).pathname).toBe('/proof');
      holderCalls.push(await request.json() as typeof holderCalls[number]);
      return Response.json({ proof: 'proof-' + holderCalls.length });
    } },
    FEDERATED_NAME_ISSUERS: { async fetch(request) {
      const path = new URL(request.url).pathname, body = await request.json() as Record<string, unknown>;
      issuerCalls.push({ path, body });
      if (path === '/locate-name') return change.locate ?? Response.json({ state: 'located', registration });
      if (path === '/enrol-name') return change.enrol ?? Response.json({ state: 'enrolled', operationId: ids.operationId });
      if (path === '/registered') return Response.json({ state: 'recorded', offerRef });
      throw Error('unexpected request');
    } },
  };
  const vault = { read: async () => structuredClone(data), write: async (_: string, r: unknown) => { data = structuredClone(r); } };
  const home = (e = env, ask: typeof consent | null = consent) => federatedHome(e, scope, session, vault, Date.now, ask ?? undefined);
  return { env, home, consent, holderCalls, issuerCalls, unused, offerRef, record: () => structuredClone(data) as Record<string, any> };
}

it('enrols an owned name through the naming holder and issuer only', async () => {
  const f = setup();
  const view = await f.home().act({ action: 'enrol', name: 'sample.me' });
  expect(view).toMatchObject({ name: 'offered', nameEnrolment: true, enrolment: { name: 'sample.me', state: 'recorded' } });
  expect(f.issuerCalls.map(c => c.path)).toEqual(['/locate-name', '/enrol-name', '/registered']);
  expect(f.issuerCalls[0]!.body).toEqual({ name: 'sample.me', subject: scope.subject });
  expect(f.issuerCalls[1]!.body).toEqual({ proof: 'proof-1', registration });
  expect(f.issuerCalls[2]!.body).toEqual({ proof: 'proof-2', operationId: ids.operationId });
  // Two consents, each for one exact intent with the recorded enrolment.
  const enrolled = { ...ids, name: 'sample.me', holder: f.record().enrolment.holder };
  expect(f.consent.mock.calls.map(([intent, e]) => [(intent as any).action, (intent as any).operationId, e])).toEqual([
    [{ issuer: nameIssuer, purpose: 'name.register', operation: 'enrol', reference: ids.operationId }, ids.operationId, enrolled],
    [{ issuer: nameIssuer, purpose: 'name.register', operation: 'registered', reference: ids.operationId }, ids.operationId, enrolled],
  ]);
  // Each handle is used once, and the Home session token never leaves.
  const handles = await Promise.all(f.consent.mock.results.map(r => r.value));
  expect(f.holderCalls.map(c => c.session)).toEqual(handles);
  expect(new Set(handles).size).toBe(2);
  expect(JSON.stringify([f.holderCalls, f.issuerCalls])).not.toContain(session);
  expect(f.holderCalls[0]!.scope).toEqual({ ...scope, audience, operation: 'enrol', reference: ids.operationId,
    purpose: 'name.register', operationId: ids.operationId });
  expect(f.unused).not.toHaveBeenCalled();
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
