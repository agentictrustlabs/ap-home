import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf as digest, credentialStatusHead, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusActs, type IssuerActOptions } from '../src/credential-status-acts.js';
import { createPublicationJournal, statusCommitmentCall } from '../src/issuer-publication-journal.js';
import { createMembershipIssuance, membershipIssuanceEndpoint, type MembershipConnection } from '../src/estate-membership-issuance.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const hash = (n: string) => ('0x' + n.repeat(64)) as Hex32;
const owner = '0x1111111111111111111111111111111111111111';
const issuer = 'eip155:41:' + owner;
const pin = { issuer: owner, resolver: '0x2222222222222222222222222222222222222222', chainId: 41, predicate: hash('1') } as const;
const member = '0x' + '3'.repeat(40), other = '0x' + '4'.repeat(40);
const opened: ReturnType<typeof sqliteVault>[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.sqlite.close(); });
const b64u = (b: ArrayBuffer | Uint8Array | string) => Buffer.from(b as never).toString('base64url');

async function setup() {
  const db = sqliteVault();
  opened.push(db);
  const { vault } = db;
  let time = 1_800_000_000_000, block = 1n, commitment = hash('0');
  const chain = (value: Hex32) => { commitment = value; block++; };
  const options: IssuerActOptions = {
    profile: pin, vault, now: () => time, observerId: 'eip155:42:0x' + 'b'.repeat(40),
    readFinal: async () => ({ block, blockHash: hash('f'), observedAtMs: time, freshUntilMs: time + 60000, commitment }),
    authorize: async () => true, verifyObserver: async () => null,
    facets: ['issuer-key:vc-jose:pilot-connect-1', 'issuer-key:sd-jwt:pilot-connect-1'],
    authorizeInventory: async () => true, authorizeReservation: async () => true, authorizeStatus: async () => 'authorized',
  };
  const journal = createPublicationJournal(options);
  const genesis = credentialStatusHead(issuer, 1, []);
  await journal.begin(hash('e'), 0);
  chain(statusCommitmentCall(pin, genesis).commitment);
  await journal.finalize(hash('e'), genesis);
  const acts = createIssuerStatusActs(options);
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  const badge = (c: MembershipConnection, slots: readonly { list: string; index: number }[]) =>
    ({ id: 'urn:test:' + c.operation, iss: 'did:web:home.example:a:' + owner, sub: c.member, nbf: c.observedAt, exp: c.observedAt + 1000, index: slots[0]!.index });
  const sign = async (document: object, key = keys.privateKey) => {
    const input = b64u(JSON.stringify({ alg: 'ES256', typ: 'vc+jwt' })) + '.' + b64u(JSON.stringify(document));
    return input + '.' + b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input)));
  };
  // The independent observer and the issuer's transaction ceremony, as the operator binds them.
  const world = { accept: true, mined: true, observed: true };
  const confirmed = new Set<string>();
  const submit = vi.fn(async (p: { commitment: Hex32 }) => {
    if (!world.mined) return 'pending' as const;
    if (commitment !== p.commitment) chain(p.commitment);
    return 'final' as const;
  });
  const service = createMembershipIssuance({
    acts: { ...acts, confirm: async (r) => { confirmed.add(r); }, readConfirmedHead: async (_i, r) => confirmed.has(r) ? {} as never : null },
    finalizedHead: () => journal.readFinalizedHead(issuer), vault,
    pins: { estate: 'pilot', chainId: 41, issuer: owner, policyDigest: hash('3'), publicKeyJwk: { kty, crv, x, y } },
    now: () => time, acceptMember: async () => world.accept, badge, submit,
    observe: async (head) => world.observed ? digest({ observed: head }) as Hex32 : null,
  });
  const at = () => Math.floor(time / 1000);
  const propose = (m = member, operation = hash('a')) => ({ member: m, custody: { kind: 'eoa' as const, address: '0x' + '7'.repeat(40) }, operation, observedAt: at(), expiresAt: at() + 300 });
  return { service, vault, sign, badge, keys, world, submit, journal, propose, at, pass: (ms: number) => { time += ms; } };
}

describe.runIf(sqliteAvailable)('estate membership issuance in the issuer vault', () => {
  it('keeps the first observation and one reservation per member across retries', async () => {
    const { service, propose, pass } = await setup();
    const first = await service.open(propose());
    if (first.state !== 'open') throw Error();
    pass(20_000);
    const again = await service.open(propose(member, hash('b')));
    expect(again).toEqual(first);
    const second = await service.open(propose(other, hash('c')));
    if (second.state !== 'open') throw Error();
    expect(second.slots[0]!.index).not.toBe(first.slots[0]!.index);
    expect((await service.approval(hash('a')))?.reservation).toEqual({ operation: hash('a'), issuer, policyDigest: hash('3'), slots: first.slots });
    expect(await service.approval(hash('b'))).toBeNull();
  });
  it('refuses a member the estate does not accept, the issuer as its own member, and stale or long observations', async () => {
    const { service, propose, world, at } = await setup();
    await expect(service.open(propose(owner))).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...propose(), observedAt: at() - 60 })).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...propose(), expiresAt: at() + 301 })).rejects.toThrow('membership_connection_invalid');
    world.accept = false;
    await expect(service.open(propose())).rejects.toThrow('membership_not_accepted');
    expect(await service.approval(hash('a'))).toBeNull();
  });
  it('keeps only the credential its own records require, signed by the pinned key', async () => {
    const { service, propose, sign, badge } = await setup();
    const o = await service.open(propose());
    if (o.state !== 'open') throw Error();
    const document = badge(o.connection, o.slots);
    const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    await expect(service.record({ operation: hash('a'), credential: await sign({ ...document, sub: other }) })).rejects.toThrow('membership_credential_mismatch');
    await expect(service.record({ operation: hash('a'), credential: await sign(document, stranger.privateKey) })).rejects.toThrow('membership_credential_mismatch');
    await expect(service.advance(hash('a'))).rejects.toThrow('membership_not_signed');
    await expect(service.record({ operation: hash('d'), credential: await sign(document) })).rejects.toThrow('membership_delivery_missing');
  });
  it('holds delivery until the commitment is final and independently observed, then delivers the first signed copy', async () => {
    const { service, propose, sign, badge, world, submit, journal, vault } = await setup();
    const o = await service.open(propose());
    if (o.state !== 'open') throw Error();
    const credential = await sign(badge(o.connection, o.slots));
    world.mined = false;
    expect(await service.record({ operation: hash('a'), credential })).toEqual({ state: 'pending', operation: hash('a') });
    expect(await journal.readFinalizedHead(issuer)).toBeNull();
    expect(await service.approval(hash('a'))).toBeNull();
    world.mined = true; world.observed = false;
    expect((await service.advance(hash('a'))).state).toBe('pending');
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 2, count: 1 });
    world.observed = true;
    expect(await service.open(propose(member, hash('b')))).toEqual({ state: 'delivered', operation: hash('a'), credential });
    expect(await service.record({ operation: hash('a'), credential: await sign(badge(o.connection, o.slots)) })).toMatchObject({ credential });
    expect(submit).toHaveBeenCalledTimes(2);
    const issued = await vault.readStored(owner, 'vault:credential.issued:' + digest(badge(o.connection, o.slots)));
    expect(issued?.data).toMatchObject({ type: 'ap.issuance.v1', credentialType: 'urn:ap:EstateMembership' });
  });
  it('lets a second member through only after the first publication is final', async () => {
    const { service, propose, sign, badge, world, journal } = await setup();
    const a = await service.open(propose()), b = await service.open(propose(other, hash('c')));
    if (a.state !== 'open' || b.state !== 'open') throw Error();
    world.mined = false;
    await service.record({ operation: hash('a'), credential: await sign(badge(a.connection, a.slots)) });
    expect((await service.record({ operation: hash('c'), credential: await sign(badge(b.connection, b.slots)) })).state).toBe('pending');
    world.mined = true;
    expect((await service.advance(hash('a'))).state).toBe('delivered');
    expect((await service.advance(hash('c'))).state).toBe('delivered');
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 3, count: 2 });
  });
  it('replaces a connection whose evidence aged out unsigned, and renews after the credential expires', async () => {
    const { service, propose, sign, badge, pass } = await setup();
    await service.open(propose());
    pass(301_000);
    const fresh = await service.open(propose(member, hash('b')));
    if (fresh.state !== 'open') throw Error();
    expect(fresh.connection.operation).toBe(hash('b'));
    await expect(service.open(propose(other, hash('a')))).rejects.toThrow('membership_operation_reused');
    expect((await service.record({ operation: hash('b'), credential: await sign(badge(fresh.connection, fresh.slots)) })).state).toBe('delivered');
    pass(1_001_000);
    expect((await service.open(propose(member, hash('c')))).state).toBe('open');
  });
  it('answers only its own caller on its three paths', async () => {
    const { service, propose } = await setup();
    const token = 't'.repeat(43);
    const endpoint = membershipIssuanceEndpoint(service, Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex'));
    const call = (path: string, body: object, bearer = token, extra: Record<string, string> = {}) => endpoint(new Request('https://issuer.internal/v1/estate-membership/' + path,
      { method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) }));
    expect((await call('open', propose(), 'u'.repeat(43))).status).toBe(403);
    expect((await call('open', propose(), token, { origin: 'https://home.example' })).status).toBe(403);
    expect((await call('open', { ...propose(), extra: 1 })).status).toBe(403);
    expect((await call('approval', { operation: hash('a') })).status).toBe(403);
    const ok = await call('open', propose());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ state: 'open' });
    expect(await (await call('advance', { operation: hash('a') })).json()).toEqual({ error: 'membership_issue_refused' });
  });
});
