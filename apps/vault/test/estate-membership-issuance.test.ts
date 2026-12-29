import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStatusBitstring, credentialDigestOf as digest, credentialStatusHead, restoreCredentialStatusSlots, setStatusBit,
  type CredentialStatusCommand, type CredentialStatusHeadV1, type CredentialStatusHistoryV1, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusActs, forgetInventories, provenPart, type IssuerActOptions, type ProvenInventory, type ProvenPart } from '../src/credential-status-acts.js';
import { issuerStatusStore } from '../src/credential-status-store.js';
import { createPublicationJournal, statusCommitmentCall } from '../src/issuer-publication-journal.js';
import { createIssuerStatusReceiptStore } from '../src/issuer-status-receipt.js';
import { createScheduledPublication } from '../src/issuer-scheduled-publication.js';
import { retainedObservation } from '../src/estate-membership-ports.js';
import { OPEN_JOIN_DELIVERY_TRIES, OPEN_JOIN_TRIES, OPEN_JOIN_WAIT_MS, OPEN_SIGNED_DELIVERY_TRIES, createMembershipIssuance, membershipIssuanceEndpoint, type MembershipConnection } from '../src/estate-membership-issuance.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const hash = (n: string) => ('0x' + n.repeat(64)) as Hex32;
const sha = (n: string) => 'sha256:' + n.repeat(64);
const OWNER = '0x1111111111111111111111111111111111111111', owner = OWNER;
const issuer = 'eip155:41:' + owner;
const observerId = 'eip155:42:0x' + 'b'.repeat(40);
const PIN = { issuer: owner, resolver: '0x2222222222222222222222222222222222222222', chainId: 41, predicate: hash('1') } as const;
const facets = ['issuer-key:vc-jose:pilot-connect-1', 'issuer-key:sd-jwt:pilot-connect-1'] as const;
const member = '0x' + '3'.repeat(40), other = '0x' + '4'.repeat(40);
const opened: ReturnType<typeof sqliteVault>[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.sqlite.close(); });
const b64u = (b: ArrayBuffer | Uint8Array | string) => Buffer.from(b as never).toString('base64url');
const PERIOD = 3_600_000;

/**
 * The issuer vault with the real journal, status acts, receipt store and scheduled publication, and fakes for
 * everything PUBLIC: the chain (every commitment call that was made), the published lists and the revision document.
 * `publicOutputs()` is all of it, so a test can require an act to leave the public world byte for byte as it was.
 */
async function setup(owner: `0x${string}` = OWNER) {
  const issuer = 'eip155:41:' + owner, pin = { ...PIN, issuer: owner };
  const db = sqliteVault();
  opened.push(db);
  const { vault } = db;
  let time = 1_800_000_000_000, block = 1n, commitment = hash('0');
  const calls: { to: string; data: string }[] = [];
  const mine = (value: Hex32) => { commitment = value; block++; };
  const world = { accept: true, mined: true, observed: true, inventoryWrites: true, failing: null as string | null, waited: undefined as undefined | (() => void) };
  const written: string[] = [];
  const observations = vi.fn();
  const counts = { inventory_replays: 0, inventory_reused: 0 };
  const verifyObserver: IssuerActOptions['verifyObserver'] = async (b) => ({ ...b, observerRef: sha('c'), authenticated: true,
    independent: true, finalized: true, pending: false, observedAtMs: time, freshUntilMs: time + 60000 });
  // The acts' vault, with one switch: the private inventory write (the intake) can be made to fail.
  const guarded: IssuerActOptions['vault'] = { readStored: vault.readStored, livePrefix: vault.livePrefix, page: vault.page,
    async writeGuarded(o, resource, data, cond) {
      if (!world.inventoryWrites && resource.includes(':intake:')) throw Error('vault_unavailable');
      if (world.failing && resource.includes(world.failing)) throw Error('vault_unavailable');
      await vault.writeGuarded(o, resource, data, cond);
      written.push(/delivery:.*|issued|origin/.exec(resource)?.[0] ?? resource);
    } };
  const options: IssuerActOptions = {
    profile: pin, vault: guarded, now: () => time, observerId,
    readFinal: async () => ({ block, blockHash: hash('f'), observedAtMs: time, freshUntilMs: time + 60000, commitment }),
    authorize: async () => true, verifyObserver, facets, count: (name) => { counts[name]++; },
    authorizeInventory: async () => true, authorizeReservation: async () => true, authorizeStatus: async () => 'authorized',
  };
  const journal = createPublicationJournal(options);
  const genesis = credentialStatusHead(issuer, 1, []);
  await journal.begin(hash('e'), 0);
  mine(statusCommitmentCall(pin, genesis).commitment);
  await journal.finalize(hash('e'), genesis);
  const acts = createIssuerStatusActs(options);

  // The public status documents, as a publisher derives them from the finalized head and the vault's inventory:
  // one bit per entry, set only for a revoked (or suspended) credential, and a revision naming the head's sequence.
  // Deterministic on purpose: equal bytes mean an equal public state.
  const store = issuerStatusStore(vault, owner, 41);
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  let served = { lists: {} as Record<string, string>, revision: '' };
  async function republish() {
    const current = await journal.readFinalizedHead(issuer);
    if (!current) return served;                      // an act is pending: the held set is what a reader gets
    const slots = restoreCredentialStatusSlots(current.head, await store.histories() as unknown as CredentialStatusHistoryV1[]);
    const bits = { revocation: createStatusBitstring(), suspension: createStatusBitstring(), token: createStatusBitstring() };
    for (const s of slots) {
      if (s.list === facets[0]) { setStatusBit(bits.revocation, s.index, s.status === 'revoked'); setStatusBit(bits.suspension, s.index, s.status === 'suspended'); }
      else setStatusBit(bits.token, s.index, s.status !== 'valid');
    }
    const lists = Object.fromEntries(Object.entries(bits).map(([k, b]) => [k, hex(b)]));
    served = { lists, revision: JSON.stringify({ iss: issuer, sequence: current.head.sequence,
      lists: Object.fromEntries(Object.entries(lists).map(([k, b]) => [k, digest({ b })])) }) };
    return served;
  }
  /** Every public output: the on-chain property and each call that set it, the three lists, the revision. */
  const publicOutputs = async () => structuredClone({ chain: { commitment, block: String(block), calls }, ...await republish() });

  const submit = vi.fn(async (p: { commitment: Hex32; head: CredentialStatusHeadV1 }) => {
    if (!world.mined) return 'pending' as const;
    if (commitment !== p.commitment) { const call = statusCommitmentCall(pin, p.head); calls.push({ to: call.to, data: call.data }); mine(p.commitment); }
    return 'final' as const;
  });
  const at = () => Math.floor(time / 1000);
  const receipts = createIssuerStatusReceiptStore({ vault, owner, chainId: 41, observerId, now: () => time, authorize: async () => true, verifyObserver });
  const observe = retainedObservation({ issuer, receipts, commitment: (head) => statusCommitmentCall(pin, head).commitment, read: async (head) => {
    observations(head.sequence);
    return world.observed ? { type: 'IssuerStatusReadbackV1', issuer, sequence: head.sequence, revisionDigest: sha('1'),
      listDigests: { revocation: sha('2'), suspension: sha('3'), token: sha('4') }, issuedAt: at() - 10, expiresAt: at() + 600, observedAtMs: time } : null;
  } });
  const publication = createScheduledPublication({ acts, finalizedHead: () => journal.readFinalizedHead(issuer), vault,
    issuer: owner, chainId: 41, now: () => time, periodMs: PERIOD, submit, observe, wait: async () => { world.waited?.(); } });

  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  const badge = (c: MembershipConnection, slots: readonly { list: string; index: number }[]) =>
    ({ id: 'urn:test:' + c.operation, iss: 'did:web:home.example:a:' + owner, sub: c.member, nbf: c.observedAt, exp: c.observedAt + 100_000, index: slots[0]!.index });
  const sign = async (document: object, key = keys.privateKey) => {
    const input = b64u(JSON.stringify({ alg: 'ES256', typ: 'vc+jwt' })) + '.' + b64u(JSON.stringify(document));
    return input + '.' + b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input)));
  };
  // The email row's document states its validity as timestamps, not as `nbf`/`exp`: the row's `interval` reads it.
  const emailBadge = (c: MembershipConnection, slots: readonly { list: string; index: number }[]) =>
    ({ id: 'urn:test:email:' + c.operation, issuer: 'did:web:home.example:a:' + owner, holder: c.member, from: c.observedAt, until: c.observedAt + 86_400, index: slots[0]!.index });
  const accepted = vi.fn(async (_c: MembershipConnection, _e: unknown) => world.accept);
  // Two rows of the estate's table: each its own pinned policy, acceptance rule and credential.
  const types = {
    member: { policyDigest: hash('3'), accept: accepted, badge, interval: (c: Record<string, unknown>) => ({ from: Number(c.nbf), until: Number(c.exp) }) },
    email: { policyDigest: hash('5'), accept: accepted, badge: emailBadge, interval: (c: Record<string, unknown>) => ({ from: Number(c.from), until: Number(c.until) }) },
    // The name's document states the name its evidence is about.
    name: { policyDigest: hash('6'), accept: accepted, badge: (c: MembershipConnection, slots: readonly { list: string; index: number }[], e: { receipt?: string }) => ({ ...emailBadge(c, slots), name: e.receipt }),
      interval: (c: Record<string, unknown>) => ({ from: Number(c.from), until: Number(c.until) }) },
  };
  const pins = { estate: 'pilot', chainId: 41, issuer: owner, publicKeyJwk: { kty, crv, x, y } };
  // A request that finds a young unsigned issuance waits for its signature (spec 466 L7). Here the wait is instant.
  const wait = async () => {};
  const service = createMembershipIssuance({ acts, vault: guarded, pins, now: () => time, types, wait });
  /** The same issuer with the member row only, as on a host that has no mailbox verifier. */
  const memberOnly = () => createMembershipIssuance({ acts, vault, pins, now: () => time, types: { member: types.member }, wait });
  const propose = (m = member, operation = hash('a')) => ({ member: m, custody: { kind: 'eoa' as const, address: '0x' + '7'.repeat(40) }, operation, observedAt: at(), expiresAt: at() + 300 });
  const receipt = 'aGVhZGVy.cGF5bG9hZA.c2ln';
  const proposeEmail = (m = member, operation = hash('d')) => ({ type: 'email' as const, member: m, receipt, operation, observedAt: at(), expiresAt: at() + 300 });
  /** Open, sign and record one member's credential; the reply is whatever `record` answered. */
  async function issue(m = member, operation = hash('a')) {
    const o = await service.open(propose(m, operation));
    if (o.state !== 'open') throw Error('expected_open');
    const document = badge(o.connection, o.slots);
    const credential = await sign(document);
    return { credential, credentialDigest: digest(document) as Hex32, slots: o.slots, reply: await service.record({ operation, credential }) };
  }
  const revoke = (credentialDigest: Hex32): CredentialStatusCommand => ({ issuer, credentialDigest, policyDigest: hash('3'), actor: issuer,
    action: 'revoke', at: at(), expectedRevision: 0, operationId: digest({ revoke: credentialDigest }) as Hex32,
    mandateDigest: hash('6'), evidenceDigest: hash('7'), reasonRef: hash('8') });
  /** A second request for the same row that gets in just before this service moves the row's pointer. */
  const raced = (between: () => Promise<void>, wait: (ms: number) => Promise<void>, writes: string[] = []) => {
    let fired = false;
    return createMembershipIssuance({ acts, pins, now: () => time, types, wait, vault: { readStored: vault.readStored,
      async writeGuarded(o, resource, data, cond) {
        writes.push(resource);
        if (!fired && resource.includes(':delivery:member:')) { fired = true; await between(); }
        return vault.writeGuarded(o, resource, data, cond);
      } } as never });
  };
  return { options, written, counts, exec: db.exec, service, raced, memberOnly, accepted, emailBadge, proposeEmail, receipt, acts, vault, sign, badge, keys, world, submit, observations, journal, publication, propose, issue, revoke, at,
    publicOutputs, calls, pass: (ms: number) => { time += ms; } };
}

describe.runIf(sqliteAvailable)('estate membership issuance in the issuer vault', () => {
  it('two opens for one row: the one that lost the row waits for the winner’s signed credential and goes on from it (spec 466 L4)', async () => {
    const { service, raced, propose, sign, badge } = await setup();
    // The winner opens, and signs while the loser waits.
    let winner: Awaited<ReturnType<typeof service.open>> | undefined;
    const waits: number[] = [];
    const loser = raced(async () => { winner = await service.open(propose(member, hash('b'))); }, async (ms) => {
      waits.push(ms);
      if (waits.length === 2 && winner?.state === 'open')
        await service.record({ operation: hash('b'), credential: await sign(badge(winner.connection, winner.slots)) });
    });
    const joined = await loser.open(propose(member, hash('a')));
    expect(winner).toMatchObject({ state: 'open' });
    // Two for the signature, then a bounded time for the winner to deliver it (here it could not: nothing is confirmed).
    expect(waits).toEqual(Array(2 + OPEN_JOIN_DELIVERY_TRIES).fill(OPEN_JOIN_WAIT_MS));
    // It continues from the winner's record: the winner's operation, never its own, and no refusal.
    expect(joined).toMatchObject({ operation: hash('b') });
    expect(['pending', 'delivered']).toContain(joined.state);
    // The row is the winner's: a later request for this member is answered from it, whatever it proposes.
    expect(await service.open(propose(member, hash('c')))).toMatchObject({ operation: hash('b') });
  });

  it('two opens for one row: a winner that never signs hands its connection to the one that waited, after a bounded wait', async () => {
    const { service, raced, propose } = await setup();
    let winner: Awaited<ReturnType<typeof service.open>> | undefined;
    const waits: number[] = [];
    const loser = raced(async () => { winner = await service.open(propose(member, hash('b'))); }, async (ms) => { waits.push(ms); });
    const joined = await loser.open(propose(member, hash('a')));
    expect(waits).toHaveLength(OPEN_JOIN_TRIES);
    expect(waits.reduce((a, b) => a + b)).toBe(30_000);   // looking more often is not waiting longer
    expect(joined).toEqual(winner);                                 // the same connection and slots: the same document
    expect(joined).toMatchObject({ state: 'open', connection: { operation: hash('b') } });
  });

  it('a request that finds the credential signed moments ago waits for the request that is delivering it, a bounded time, and then delivers it itself', async () => {
    // A member credential signed and kept, whose delivery had not finished: `confirmed` is absent.
    const { service, raced, propose, sign, badge, vault } = await setup();
    const first = await service.open(propose());
    if (first.state !== 'open') throw Error();
    expect((await service.record({ operation: hash('a'), credential: await sign(badge(first.connection, first.slots)) })).state).toBe('pending');

    // The other request finishes while this one waits: this one answers from that record and writes nothing.
    const writes: string[] = [];
    const waits: number[] = [];
    const finish = async () => {
      const row = await vault.readStored(owner, 'vault:credential.publication:delivery:' + hash('a'));
      await vault.writeGuarded(owner, 'vault:credential.publication:delivery:' + hash('a'), { ...(row!.data as object), confirmed: { receiptDigest: hash('9'), sequence: 1, at: 1 } }, { expectRev: row!.rev });
    };
    const waiter = raced(async () => {}, async (ms) => { waits.push(ms); }, writes);
    const alone = await waiter.open(propose(member, hash('c')));
    // Nobody finished it: after the bounded wait this request delivers it itself (here nothing is confirmed: pending).
    expect(waits).toEqual(Array(OPEN_SIGNED_DELIVERY_TRIES).fill(OPEN_JOIN_WAIT_MS));
    expect(alone).toEqual({ state: 'pending', operation: hash('a') });

    waits.length = writes.length = 0;
    const second = raced(async () => {}, async (ms) => { waits.push(ms); if (waits.length === 1) await finish(); }, writes);
    expect(await second.open(propose(member, hash('d')))).toMatchObject({ state: 'delivered', operation: hash('a') });
    expect(waits).toEqual([OPEN_JOIN_WAIT_MS]);
    expect(writes).toEqual([]);

    // Older than that, nobody is delivering it: no wait at all.
    const old = await setup();
    const o = await old.service.open(old.propose());
    if (o.state !== 'open') throw Error();
    await old.service.record({ operation: hash('a'), credential: await old.sign(old.badge(o.connection, o.slots)) });
    old.pass(61_000);
    const late: number[] = [];
    await old.raced(async () => {}, async (ms) => { late.push(ms); }).open(old.propose(member, hash('c')));
    expect(late).toEqual([]);
  });

  it('a request that finds an issuance opened moments ago and not signed waits for its signature; an old one it signs itself (spec 466 L7)', async () => {
    const { service, raced, propose, sign, badge, pass } = await setup();
    const first = await service.open(propose());
    if (first.state !== 'open') throw Error();
    // Opened moments ago by another request, which signs while this one waits.
    const waits: number[] = [];
    const waiter = raced(async () => {}, async (ms) => {
      waits.push(ms);
      if (waits.length === 2) await service.record({ operation: hash('a'), credential: await sign(badge(first.connection, first.slots)) });
    });
    const joined = await waiter.open(propose(member, hash('c')));
    // Two for the signature, then a bounded time for the winner to deliver it (here it could not: nothing is confirmed).
    expect(waits).toEqual(Array(2 + OPEN_JOIN_DELIVERY_TRIES).fill(OPEN_JOIN_WAIT_MS));
    expect(joined).toMatchObject({ operation: hash('a') });
    expect(['pending', 'delivered']).toContain(joined.state);          // it went on from the signed record: no second signature asked

    // Opened over a minute ago and still not signed: that request has stopped. This one is handed the connection.
    const b = await setup();
    const stale = await b.service.open(b.propose());
    b.pass(61_000);
    const none: number[] = [];
    const later = await b.raced(async () => {}, async (ms) => { none.push(ms); }).open(b.propose(member, hash('c')));
    expect(none).toEqual([]);
    expect(later).toEqual(stale);
    void pass;
  });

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
  it('delivers against the publication confirmed now, without waiting for a new one, and delivers the first signed copy', async () => {
    const { service, propose, issue, sign, publication, submit, observations, journal, vault } = await setup();
    // No publication has been observed yet: the credential is signed and kept privately, and not delivered.
    const first = await issue();
    expect(first.reply).toEqual({ state: 'pending', operation: hash('a') });
    expect(await service.approval(hash('a'))).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    expect(observations).not.toHaveBeenCalled();
    const issued = await vault.readStored(owner, 'vault:credential.issued:' + first.credentialDigest);
    expect(issued?.data).toMatchObject({ type: 'ap.issuance.v1', credentialType: 'urn:ap:EstateMembership' });
    const kept = await vault.readStored(owner, 'vault:credential.publication:intake:1:origin:' + first.credentialDigest);
    expect(kept?.data).toMatchObject({ type: 'IssuerStatusIntakeV1', kind: 'origin', sequence: 1 });
    // The operator's clock publishes and has the publication observed. Delivery then needs nothing else.
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 2 });
    const sent = submit.mock.calls.length, asked = observations.mock.calls.length;
    expect(await service.open(propose(member, hash('b')))).toEqual({ state: 'delivered', operation: hash('a'), credential: first.credential });
    expect(await service.advance(hash('a'))).toMatchObject({ state: 'delivered', credential: first.credential });
    expect(submit.mock.calls.length).toBe(sent);
    expect(observations.mock.calls.length).toBe(asked);
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 2, count: 1 });
    // A later signature over the same document changes nothing: the first signed copy is the one delivered.
    const payload = JSON.parse(Buffer.from(first.credential.split('.')[1]!, 'base64url').toString());
    expect(await service.record({ operation: hash('a'), credential: await sign(payload) })).toMatchObject({ credential: first.credential });
  });
  it('delivers two members against the same publication; the next scheduled act covers both in one head', async () => {
    const { issue, publication, journal, calls, pass, service } = await setup();
    await publication.tick();
    const a = await issue(), b = await issue(other, hash('c'));
    expect(a.reply.state).toBe('delivered');
    expect(b.reply.state).toBe('delivered');
    expect(calls).toHaveLength(0);
    pass(PERIOD);
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 2 });
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 2, count: 2 });
    expect(calls).toHaveLength(1);                    // one commitment for both, at the scheduled time
    expect((await service.advance(hash('a'))).state).toBe('delivered');
  });
  it('replaces a connection whose evidence aged out unsigned, and renews after the credential expires', async () => {
    const { service, propose, sign, badge, pass, publication } = await setup();
    await service.open(propose());
    pass(301_000);
    await publication.tick();
    const fresh = await service.open(propose(member, hash('b')));
    if (fresh.state !== 'open') throw Error();
    expect(fresh.connection.operation).toBe(hash('b'));
    await expect(service.open(propose(other, hash('a')))).rejects.toThrow('membership_operation_reused');
    expect((await service.record({ operation: hash('b'), credential: await sign(badge(fresh.connection, fresh.slots)) })).state).toBe('delivered');
    pass(100_001_000);
    await publication.tick();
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

// Ring 0 spec 465 D1 / §6.3 rule 7: Email Verified is a second row of the same issuer, through the same harness.
describe.runIf(sqliteAvailable)('a second credential type through the same harness', () => {
  const delivery = 'vault:credential.publication:delivery:';
  it('keeps the member row’s records exactly as they were stored before there was a second type', async () => {
    const { service, propose, vault } = await setup();
    await service.open(propose());
    const pointer = await vault.readStored(owner, delivery + 'member:' + member);
    expect(pointer?.data).toEqual({ operation: hash('a') });
    const kept = await vault.readStored(owner, delivery + hash('a'));
    expect(Object.keys(kept!.data as object)).toEqual(['type', 'issuer', 'policyDigest', 'connection', 'custody', 'slots']);
    expect(kept!.data).toMatchObject({ type: 'EstateMembershipDeliveryV1', policyDigest: hash('3'), custody: { kind: 'eoa' } });
    expect(await service.approval(hash('a'))).toMatchObject({ type: 'member', custody: { kind: 'eoa' }, evidence: { kind: 'custody-session' } });
  });
  it('opens the email row on its receipt, under its own policy, pointer and slots', async () => {
    const { service, proposeEmail, receipt, accepted, vault, emailBadge } = await setup();
    const o = await service.open(proposeEmail());
    if (o.state !== 'open') throw Error();
    expect(accepted).toHaveBeenCalledWith(o.connection, { kind: 'mailbox-challenge', receipt });
    expect((await vault.readStored(owner, delivery + 'email:' + member))?.data).toEqual({ operation: hash('d') });
    expect(await vault.readStored(owner, delivery + 'member:' + member)).toBeNull();
    const kept = (await vault.readStored(owner, delivery + hash('d')))!.data as Record<string, unknown>;
    expect(kept).toMatchObject({ credentialType: 'email', policyDigest: hash('5'), receipt });
    expect(kept.custody).toBeUndefined();
    const approval = await service.approval(hash('d'));
    expect(approval).toMatchObject({ type: 'email', evidence: { kind: 'mailbox-challenge', receipt },
      reservation: { operation: hash('d'), issuer, policyDigest: hash('5'), slots: o.slots } });
    expect(approval!.credential).toEqual(emailBadge(o.connection, o.slots));
    expect('custody' in approval!).toBe(false);
  });
  it('has one issuance in flight per (type, member): the two types of one member do not share or replace each other', async () => {
    const { service, propose, proposeEmail, pass } = await setup();
    const m = await service.open(propose());
    const e = await service.open(proposeEmail());
    if (m.state !== 'open' || e.state !== 'open') throw Error();
    expect(e.connection.operation).not.toBe(m.connection.operation);
    expect(e.slots[0]!.index).not.toBe(m.slots[0]!.index);
    pass(20_000);
    // A retry of either type rejoins that type's own issuance, whatever operation it proposes.
    expect(await service.open(proposeEmail(member, hash('e')))).toEqual(e);
    expect(await service.open(propose(member, hash('b')))).toEqual(m);
    // Another member's email issuance is separate again.
    const o = await service.open(proposeEmail(other, hash('c')));
    if (o.state !== 'open') throw Error();
    expect(o.slots[0]!.index).not.toBe(e.slots[0]!.index);
    // An operation belongs to one issuance of one type.
    await expect(service.open(proposeEmail('0x' + '5'.repeat(40), hash('a')))).rejects.toThrow('membership_operation_reused');
  });
  it('refuses the email row with no receipt, with the member row’s evidence, or when its rule says no; nothing is kept', async () => {
    const { service, proposeEmail, propose, world, vault, receipt } = await setup();
    const { receipt: _none, ...bare } = proposeEmail();
    await expect(service.open(bare as never)).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...bare, custody: propose().custody } as never)).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...proposeEmail(), custody: propose().custody } as never)).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...proposeEmail(), receipt: 'not a jws' })).rejects.toThrow('membership_connection_invalid');
    // The member row is never opened on a receipt, and a proposal cannot name the member row or an unknown one.
    await expect(service.open({ ...propose(), receipt } as never)).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...proposeEmail(), type: 'member' } as never)).rejects.toThrow('membership_connection_invalid');
    await expect(service.open({ ...proposeEmail(), type: 'phone' } as never)).rejects.toThrow('membership_connection_invalid');
    world.accept = false;
    await expect(service.open(proposeEmail())).rejects.toThrow('membership_not_accepted');
    expect(await vault.readStored(owner, delivery + 'email:' + member)).toBeNull();
    expect(await service.approval(hash('d'))).toBeNull();
  });
  it('opens and keeps a name on the name alone; the kept name decides the document', async () => {
    const { service, accepted, sign, vault, propose } = await setup();
    const ask = (receipt: unknown, operation = hash('d')) => { const { custody: _c, ...rest } = propose(member, operation); return { ...rest, type: 'name', receipt } as never; };
    for (const bad of [undefined, '', 'Ruth.me', 'ruth.org', 'a.b.me', 'aGVhZGVy.cGF5bG9hZA.c2ln', 7]) await expect(service.open(ask(bad))).rejects.toThrow();
    expect(await vault.readStored(owner, 'vault:credential.publication:delivery:name:' + member)).toBeNull();
    const o = await service.open(ask('ruth-2.me'));
    expect(accepted.mock.calls.at(-1)![1]).toEqual({ kind: 'name-ownership', receipt: 'ruth-2.me' });
    const approval = await service.approval(hash('d'));
    expect(approval).toMatchObject({ type: 'name', evidence: { kind: 'name-ownership', receipt: 'ruth-2.me' }, credential: { name: 'ruth-2.me' } });
    // Another name is another document, and is not kept under this issuance.
    await expect(service.record({ operation: hash('d'), credential: await sign({ ...approval!.credential, name: 'other.me' }) } as never)).rejects.toThrow();
    await service.record({ operation: hash('d'), credential: await sign(approval!.credential) } as never);
    expect(o.connection.member).toBe(member);
  });
  it('refuses a type this issuer has no row for', async () => {
    const { memberOnly, proposeEmail, propose } = await setup();
    const service = memberOnly();
    await expect(service.open(proposeEmail())).rejects.toThrow('membership_type_not_issued');
    expect((await service.open(propose())).state).toBe('open');
    expect(() => createMembershipIssuance({ acts: {} as never, vault: {} as never, now: () => 0, types: {},
      pins: { estate: 'pilot', chainId: 41, issuer: owner, publicKeyJwk: {} as never } })).toThrow('invalid_membership_issuer');
  });
  it('records and delivers the email credential, and its issuance record names the email type', async () => {
    const { service, proposeEmail, emailBadge, sign, publication, vault } = await setup();
    await publication.tick();
    const o = await service.open(proposeEmail());
    if (o.state !== 'open') throw Error();
    const document = emailBadge(o.connection, o.slots);
    const credential = await sign(document);
    await expect(service.record({ operation: hash('d'), credential: await sign({ ...document, holder: other }) })).rejects.toThrow('membership_credential_mismatch');
    expect(await service.record({ operation: hash('d'), credential })).toEqual({ state: 'delivered', operation: hash('d'), credential });
    const issued = await vault.readStored(owner, 'vault:credential.issued:' + digest(document));
    expect(issued?.data).toMatchObject({ type: 'ap.issuance.v1', credentialType: 'urn:ap:EstateEmailVerified', policyDigest: hash('5') });
    // Delivered and still valid: a new connection of the same type is answered with the same credential.
    expect(await service.open(proposeEmail(member, hash('e')))).toEqual({ state: 'delivered', operation: hash('d'), credential });
  });
  it('spends a mailbox receipt for one issuance only, in the issuer vault', async () => {
    const { service } = await setup();
    const jti = 'j'.repeat(22);
    expect(await service.receipts.claim(jti, hash('d'), 2_000_000_000)).toBe(true);
    expect(await service.receipts.claim(jti, hash('d'), 2_000_000_000)).toBe(true);     // the same issuance, checked again
    expect(await service.receipts.claim(jti, hash('e'), 2_000_000_000)).toBe(false);    // another issuance
    expect(await service.receipts.claim('k'.repeat(22), hash('e'), 2_000_000_000)).toBe(true);
    expect(await service.receipts.claim('', hash('e'), 2_000_000_000)).toBe(false);
  });
  it('takes the email proposal on the same private path, in its one closed shape', async () => {
    const { service, proposeEmail, propose } = await setup();
    const token = 't'.repeat(43);
    const endpoint = membershipIssuanceEndpoint(service, Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex'));
    const call = (body: object) => endpoint(new Request('https://issuer.internal/v1/estate-membership/open',
      { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    expect((await call({ ...proposeEmail(), custody: propose().custody })).status).toBe(403);
    expect((await call({ ...propose(), type: 'email' })).status).toBe(403);
    const ok = await call(proposeEmail());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ state: 'open', connection: { operation: hash('d') } });
  });
});

describe.runIf(sqliteAvailable)('silent issuance (Ring 0 spec 465 §6.2.0)', () => {
  it('T18 cold start distinguishes the first scheduled update from the private delivery itself', async () => {
    const { issue, publication, publicOutputs, pass } = await setup();
    await publication.tick();
    const empty = await publicOutputs();
    pass(PERIOD);
    await publication.tick();
    expect(await publicOutputs()).toEqual(empty);
    const first = await issue();
    expect(first.reply.state).toBe('delivered');
    expect(await publicOutputs()).toEqual(empty);
    // The mixed profile only allows a single empty enrollment head. A public
    // observer can detect the first non-empty period, without seeing who joined.
    pass(PERIOD);
    await publication.tick();
    const after = await publicOutputs();
    expect(after.chain.calls).toHaveLength(1);
    expect(after.revision).not.toEqual(empty.revision);
    expect(after.lists).toEqual(empty.lists);
    expect(JSON.stringify(after)).not.toContain(member);
    expect(JSON.stringify(after)).not.toContain(first.credential);
  });
  it('issuance is silent in public: issuing a credential changes no on-chain commitment, no list byte and no revision', async () => {
    const { issue, publication, publicOutputs, submit, observations, pass } = await setup();
    // An issuer with a history: one member issued and published at a scheduled time.
    await publication.tick();
    await issue();
    pass(PERIOD);
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 2 });
    const sent = submit.mock.calls.length, asked = observations.mock.calls.length;

    const before = await publicOutputs();
    const second = await issue(other, hash('c'));
    expect(second.reply).toMatchObject({ state: 'delivered', credential: second.credential });
    const after = await publicOutputs();

    expect(after).toEqual(before);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(before.chain.calls).toHaveLength(1);
    expect(before.revision).toContain('"sequence":2');
    // And nothing was even attempted: no transaction ceremony, no question to the observer.
    expect(submit.mock.calls.length).toBe(sent);
    expect(observations.mock.calls.length).toBe(asked);
    // Still nothing after the delivery is read again, until the next scheduled time.
    pass(60_000);
    expect(await publicOutputs()).toEqual(before);
  });
  it('negative twin: the scheduled act does change the public outputs, with or without an issuance', async () => {
    const { issue, publication, publicOutputs, pass } = await setup();
    await publication.tick();
    await issue();
    pass(PERIOD);
    await publication.tick();
    const before = await publicOutputs();
    await issue(other, hash('c'));
    pass(PERIOD);
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 3 });
    const after = await publicOutputs();
    expect(after.chain.commitment).not.toBe(before.chain.commitment);
    expect(after.chain.calls).toHaveLength(before.chain.calls.length + 1);
    expect(after.revision).not.toBe(before.revision);
    expect(after.revision).toContain('"sequence":3');
    // The list bytes do NOT change even here: a newly covered credential reads "valid", as its unused entry did.
    expect(after.lists).toEqual(before.lists);
    // A period with nothing issued or revoked looks the same from outside: one call, the next sequence.
    pass(PERIOD);
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 4 });
    const quiet = await publicOutputs();
    expect(quiet.chain.calls).toHaveLength(after.chain.calls.length + 1);
    expect(quiet.revision).toContain('"sequence":4');
    // A tick inside the same period publishes nothing more.
    pass(60_000);
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 4 });
    expect((await publicOutputs()).chain).toEqual(quiet.chain);
  });
  it('refuses delivery when the latest confirmed publication is stale, and delivers after the next scheduled observation', async () => {
    const { issue, service, publication, world, submit, journal, pass } = await setup();
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 1 });
    pass(300_000);                                    // the retained observation lives five minutes, no longer
    const late = await issue();
    expect(late.reply).toEqual({ state: 'pending', operation: hash('a') });
    expect(await service.advance(hash('a'))).toEqual({ state: 'pending', operation: hash('a') });
    // A head that is final on chain and not independently observed is not a confirmed publication.
    world.observed = false;
    expect(await publication.tick()).toEqual({ state: 'published', sequence: 1 });
    expect(await service.advance(hash('a'))).toEqual({ state: 'pending', operation: hash('a') });
    world.observed = true;
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 1 });
    expect(await service.advance(hash('a'))).toEqual({ state: 'delivered', operation: hash('a'), credential: late.credential });
    // Ticks inside one period refreshed the observation only. The head did not move for this issuance.
    expect(submit).not.toHaveBeenCalled();
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 1, count: 0 });
  });
  it('refuses delivery while a scheduled act is unfinished, and when the published lists do not cover the slots as valid', async () => {
    const { issue, service, acts, publication, world, pass, revoke } = await setup();
    await publication.tick();
    const a = await issue();
    expect(a.reply.state).toBe('delivered');
    // The commitment is sent and not final: there is no confirmed head, so the next member waits.
    pass(PERIOD);
    world.mined = false;
    expect(await publication.tick()).toEqual({ state: 'pending', inFlight: true });
    await expect(issue(other, hash('c'))).rejects.toThrow();   // no slot is reserved while the head is between two values
    world.mined = true;
    expect(await publication.tick()).toEqual({ state: 'observed', sequence: 2 });
    const b = await issue(other, hash('c'));
    expect(b.reply.state).toBe('delivered');
    // Slots outside the range every list covers, another credential's slots, and a credential with no private record.
    await expect(acts.covers(b.credentialDigest, [{ ...b.slots[0]!, index: 131_072 }, b.slots[1]!])).rejects.toThrow();
    await expect(acts.covers(b.credentialDigest, a.slots)).rejects.toThrow();
    await expect(acts.covers(hash('9'), b.slots)).rejects.toThrow();
    await expect(acts.covers(a.credentialDigest, a.slots)).resolves.toMatchObject({ sequence: 2 });
    // A revocation kept for the next act, then applied: the credential is not covered as valid in either state.
    expect(await publication.change(revoke(a.credentialDigest))).toEqual({ outcome: 'queued', sequence: 2 });
    await expect(acts.covers(a.credentialDigest, a.slots)).rejects.toThrow();
    pass(PERIOD);
    await publication.tick();
    await expect(acts.covers(a.credentialDigest, a.slots)).rejects.toThrow();
    await expect(acts.covers(b.credentialDigest, b.slots)).resolves.toMatchObject({ sequence: 3 });
  });
  it('never delivers a credential whose private inventory write failed', async () => {
    const { issue, service, vault, publication, world } = await setup();
    await publication.tick();
    world.inventoryWrites = false;
    const a = await issue();
    expect(a.reply).toEqual({ state: 'pending', operation: hash('a') });
    expect(await service.advance(hash('a'))).toEqual({ state: 'pending', operation: hash('a') });
    expect(await vault.readStored(owner, 'vault:credential.publication:intake:1:origin:' + a.credentialDigest)).toBeNull();
    world.inventoryWrites = true;
    expect(await service.advance(hash('a'))).toEqual({ state: 'delivered', operation: hash('a'), credential: a.credential });
  });
  it('an urgent change that meets the hourly publication helps it to its end, then applies its own', async () => {
    const { issue, publication, revoke, pass, world, journal } = await setup();
    await publication.tick();
    const a = await issue(), b = await issue(other, hash('c'));
    pass(PERIOD);
    world.mined = false;
    expect(await publication.tick()).toEqual({ state: 'pending', inFlight: true });
    // While the chain does not finish it, the change is refused by name and nothing of it is kept.
    let waits = 0;
    world.waited = () => { waits++; };
    expect(await publication.change(revoke(a.credentialDigest), { urgent: true })).toEqual({ outcome: 'refused', reason: 'publication_in_progress' });
    expect(waits).toBeGreaterThan(20);
    // The chain finishes it during the wait: the hourly head first, then the urgent one, in the same call.
    waits = 0;
    world.waited = () => { if (++waits === 2) world.mined = true; };
    expect(await publication.change(revoke(b.credentialDigest), { urgent: true })).toEqual({ outcome: 'queued', sequence: 2, publication: { state: 'published', sequence: 3 } });
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 3, count: 2 });
  });
  it('applies a revocation at the next scheduled time, and at once on the urgent path', async () => {
    const { issue, publication, publicOutputs, revoke, pass, journal } = await setup();
    await publication.tick();
    const a = await issue(), b = await issue(other, hash('c'));
    pass(PERIOD);
    await publication.tick();
    const before = await publicOutputs();
    // Kept: nothing public moves until the clock does.
    expect(await publication.change(revoke(a.credentialDigest))).toEqual({ outcome: 'queued', sequence: 2 });
    expect(await publicOutputs()).toEqual(before);
    pass(PERIOD);
    await publication.tick();
    const scheduled = await publicOutputs();
    expect(scheduled.lists.revocation).not.toBe(before.lists.revocation);
    expect(scheduled.chain.calls).toHaveLength(before.chain.calls.length + 1);
    // Urgent: published in the same call, inside the period, and only once however often it is repeated.
    pass(60_000);
    const urgent = await publication.change(revoke(b.credentialDigest), { urgent: true });
    expect(urgent).toEqual({ outcome: 'queued', sequence: 3, publication: { state: 'published', sequence: 4 } });
    const now = await publicOutputs();
    expect(now.lists.revocation).not.toBe(scheduled.lists.revocation);
    expect(now.chain.calls).toHaveLength(scheduled.chain.calls.length + 1);
    expect(await publication.change(revoke(b.credentialDigest), { urgent: true })).toEqual({ outcome: 'duplicate', sequence: 4 });
    expect((await publicOutputs()).chain).toEqual(now.chain);
    expect((await publication.read())).toMatchObject({ urgent: true, sequence: 3, finalized: true });
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({ sequence: 4, count: 2 });
  });
});

// Spec 466 §2: the inventory is read in one statement, and a result proven for a head is reused for that head only.
describe.runIf(sqliteAvailable)('the inventory behind a delivery', () => {
  const statusOf = (d: string) => 'vault:credential.status:' + d, issuedOf = (d: string) => 'vault:credential.issued:' + d;
  /** Two published credentials, then a third delivered against that head. */
  async function published(as?: `0x${string}`) {
    const w = await setup(as);
    await w.publication.tick();
    const a = await w.issue(), b = await w.issue(other, hash('c'));
    w.pass(PERIOD);
    expect(await w.publication.tick()).toEqual({ state: 'observed', sequence: 2 });
    return { ...w, a, b };
  }

  it.each<[string, (w: Awaited<ReturnType<typeof published>>) => Promise<unknown> | unknown]>([
    ['a history that is missing', (w) => w.exec('DELETE FROM vault_objects WHERE resource = ?', statusOf(w.a.credentialDigest))],
    ['a history that was deleted', (w) => w.vault.tombstone(owner, statusOf(w.a.credentialDigest))],
    ['an issuance record that is missing', (w) => w.exec('DELETE FROM vault_objects WHERE resource = ?', issuedOf(w.a.credentialDigest))],
    ['an issuance record that was withdrawn', (w) => w.vault.tombstone(owner, issuedOf(w.a.credentialDigest))],
    ['a history rewritten at the same revision', async (w) => {
      const kept = (await w.vault.readStored(owner, statusOf(w.a.credentialDigest)))!.data as CredentialStatusHistoryV1;
      w.exec('DELETE FROM vault_objects WHERE resource = ?', statusOf(w.a.credentialDigest));
      await w.vault.writeGuarded(owner, statusOf(w.a.credentialDigest), { ...kept, issuedAt: kept.issuedAt + 1 }, { expectRev: -1 });
    }],
    ['a history whose stored revision moved', (w) => w.exec('UPDATE vault_objects SET rev = rev + 1 WHERE resource = ?', statusOf(w.a.credentialDigest))],
    ['one record’s bytes under another’s name', (w) => w.exec(`UPDATE vault_objects SET (ciphertext_b64, wrapped_dek_b64, crypto_meta) =
      (SELECT ciphertext_b64, wrapped_dek_b64, crypto_meta FROM vault_objects WHERE resource = ?) WHERE resource = ?`, statusOf(w.b.credentialDigest), statusOf(w.a.credentialDigest))],
    ['a history the head does not hold', async (w) => {
      const kept = (await w.vault.readStored(owner, statusOf(w.a.credentialDigest)))!.data as CredentialStatusHistoryV1;
      const record = { type: 'ap.issuance.v1', digest: hash('9') };
      await w.vault.write({ owner, resource: issuedOf(hash('9')), data: record });
      await w.vault.writeGuarded(owner, statusOf(hash('9')), { ...kept, credentialDigest: hash('9'), issuanceDigest: digest(record), slots: kept.slots.map((s) => ({ ...s, index: s.index === 0 ? 1 : 0 })) }, { expectRev: -1 });
    }],
  ])('refuses every delivery on a replay that finds %s', async (_what, damage) => {
    const w = await published();
    forgetInventories();
    await expect(w.acts.covers(w.b.credentialDigest, w.b.slots)).resolves.toMatchObject({ sequence: 2 });
    await damage(w);
    // A new isolate replays: the whole inventory is refused, for the credential whose records are untouched too.
    forgetInventories();
    await expect(w.acts.covers(w.b.credentialDigest, w.b.slots)).rejects.toThrow();
    // A refused replay is not kept as an answer.
    const { inventory_replays } = w.counts;
    await expect(w.acts.covers(w.b.credentialDigest, w.b.slots)).rejects.toThrow();
    expect(w.counts.inventory_replays).toBe(inventory_replays + 1);
  });

  it('takes a kept proof only under this exact head, and replays without one', async () => {
    const w = await published();
    let kept: { head: string; inventory: ProvenInventory } | null = null;
    const asked: string[] = [];
    let answer: (head: string, d: string, s: readonly string[]) => Promise<ProvenPart | null> = async (head, d, s) => kept?.head === head ? provenPart(kept.inventory, d, s) : null;
    const acts = createIssuerStatusActs({ ...w.options, count: (n) => { asked.push(n); }, proven: (head, inventory) => { kept = { head, inventory: structuredClone(inventory) }; },
      proofs: { read: (...a) => answer(...a) } });
    const covers = async (x: typeof w.a, slots = x.slots) => { forgetInventories(); asked.length = 0; const r = await acts.covers(x.credentialDigest, slots).then(() => 'covered', () => 'refused'); return [r, ...asked]; };
    // Nothing kept: it proves the head itself, and the proof is offered to be kept.
    expect(await covers(w.a)).toEqual(['covered', 'inventory_replays']);
    expect(await covers(w.a)).toEqual(['covered', 'inventory_shared']);
    // Another credential's slots, and a credential the head does not hold and nothing waits for.
    expect(await covers(w.a, w.b.slots)).toEqual(['refused', 'inventory_shared']);
    forgetInventories();
    await expect(acts.covers(hash('9'), w.a.slots)).rejects.toThrow();
    // A clock that cannot be reached, or has another head's proof only: the delivery replays.
    const reads = answer;
    answer = async () => { throw Error('unreachable'); };
    expect(await covers(w.a)).toEqual(['covered', 'inventory_replays']);
    answer = (head, d, s) => reads('another ' + head, d, s);
    expect(await covers(w.a)).toEqual(['covered', 'inventory_replays']);
    answer = reads;
    // A revocation that waits for the next act stops the delivery although the kept proof says valid.
    expect(await covers(w.a)).toEqual(['covered', 'inventory_shared']);
    expect(await w.acts.defer(w.revoke(w.a.credentialDigest))).toMatchObject({ outcome: 'queued' });
    expect(await covers(w.a)).toEqual(['refused', 'inventory_shared']);
    // The credential's own records are still read live.
    await w.vault.tombstone(owner, statusOf(w.b.credentialDigest));
    expect(await covers(w.b)).toEqual(['refused', 'inventory_shared']);
  });

  it('with the head already proven, still reads the delivered credential’s own records live', async () => {
    for (const damage of ['tombstone', 'delete', 'rewrite'] as const) for (const name of [statusOf, issuedOf]) {
      const w = await published();
      await expect(w.acts.covers(w.a.credentialDigest, w.a.slots)).resolves.toMatchObject({ sequence: 2 });
      const { inventory_replays } = w.counts, resource = name(w.a.credentialDigest);
      const kept = (await w.vault.readStored(owner, resource))!.data as object;
      if (damage === 'tombstone') await w.vault.tombstone(owner, resource);
      else {
        w.exec('DELETE FROM vault_objects WHERE resource = ?', resource);
        if (damage === 'rewrite') await w.vault.writeGuarded(owner, resource, { ...kept, issuedAt: 1 }, { expectRev: -1 });
      }
      await expect(w.acts.covers(w.a.credentialDigest, w.a.slots)).rejects.toThrow();
      expect(w.counts.inventory_replays).toBe(inventory_replays);
    }
  });

  it('refuses a suspended, a revoked and a waiting credential from a proven head, and lets the others through', async () => {
    const w = await published();
    const suspend = { ...w.revoke(w.a.credentialDigest), action: 'suspend' as const };
    await expect(w.acts.covers(w.a.credentialDigest, w.a.slots)).resolves.toMatchObject({ sequence: 2 });
    expect(await w.publication.change(suspend)).toMatchObject({ outcome: 'queued' });
    await expect(w.acts.covers(w.a.credentialDigest, w.a.slots)).rejects.toThrow();       // waiting for the next act
    w.pass(PERIOD);
    expect(await w.publication.tick()).toEqual({ state: 'observed', sequence: 3 });
    await expect(w.acts.covers(w.a.credentialDigest, w.a.slots)).rejects.toThrow();       // suspended
    expect(await w.publication.change({ ...w.revoke(w.a.credentialDigest), expectedRevision: 1, operationId: hash('f') })).toMatchObject({ outcome: 'queued' });
    w.pass(PERIOD);
    expect(await w.publication.tick()).toEqual({ state: 'observed', sequence: 4 });
    await expect(w.acts.covers(w.a.credentialDigest, w.a.slots)).rejects.toThrow();       // revoked
    await expect(w.acts.covers(w.b.credentialDigest, w.b.slots)).resolves.toMatchObject({ sequence: 4 });
    // A credential that is only in the open intake, with a command waiting for it in the same intake.
    const c = await w.issue('0x' + '6'.repeat(40), hash('d'));
    expect(c.reply.state).toBe('delivered');
    expect(await w.publication.change(w.revoke(c.credentialDigest))).toMatchObject({ outcome: 'queued' });
    const replays = w.counts.inventory_replays;
    await expect(w.acts.covers(c.credentialDigest, c.slots)).rejects.toThrow();
    expect(w.counts.inventory_replays).toBe(replays);
  });

  it('never answers from another head or another issuer: each is replayed once, then reused', async () => {
    forgetInventories();
    const w = await published(), x = await published('0x2222222222222222222222222222222222222221');
    forgetInventories();
    const ask = async (v: typeof w) => { const before = { ...v.counts }; await v.acts.covers(v.b.credentialDigest, v.b.slots);
      return [v.counts.inventory_replays - before.inventory_replays, v.counts.inventory_reused - before.inventory_reused]; };
    expect(await ask(w)).toEqual([1, 0]);
    expect(await ask(x)).toEqual([1, 0]);
    expect(await ask(w)).toEqual([0, 1]);
    expect(await ask(x)).toEqual([0, 1]);
    // The other issuer's credential is not covered by this issuer's proven head.
    await expect(w.acts.covers(x.b.credentialDigest, x.b.slots)).rejects.toThrow();
    // The head moves with nothing issued: another sequence is another digest.
    w.pass(PERIOD);
    expect(await w.publication.tick()).toEqual({ state: 'observed', sequence: 3 });
    forgetInventories();
    expect(await ask(w)).toEqual([1, 0]);
    // Bounded: a third head drops the oldest.
    expect(await ask(x)).toEqual([1, 0]);
    const y = await published('0x2222222222222222222222222222222222222223');
    expect(await ask(y)).toEqual([0, 1]);                        // proven by its own scheduled act a moment ago
    expect(await ask(w)).toEqual([1, 0]);
  });

  it('writes the signed copy, the issued record, the origin and the delivery in that order, and nothing after a write that fails', async () => {
    for (const fail of [null, 'delivery:' + hash('a'), 'credential.issued:', 'intake:'] as const) {
      const w = await setup();
      await w.publication.tick();
      const o = await w.service.open(w.propose());
      if (o.state !== 'open') throw Error();
      w.world.failing = fail;
      w.written.length = 0;
      const recorded = w.service.record({ operation: hash('a'), credential: await w.sign(w.badge(o.connection, o.slots)) });
      if (fail === 'delivery:' + hash('a')) await expect(recorded).rejects.toThrow('vault_unavailable');
      else expect((await recorded).state).toBe(fail ? 'pending' : 'delivered');
      await new Promise((r) => setTimeout(r, 5));
      const all = ['delivery:' + hash('a'), 'issued', 'origin', 'delivery:' + hash('a')];
      expect(w.written).toEqual(all.slice(0, fail === null ? 4 : fail === 'intake:' ? 2 : fail === 'credential.issued:' ? 1 : 0));
    }
  });
});
