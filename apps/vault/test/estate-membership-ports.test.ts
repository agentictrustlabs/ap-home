import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf as digest, credentialStatusHead, type CredentialStatusHeadV1, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusActs, type IssuerActOptions } from '../src/credential-status-acts.js';
import { createPublicationJournal, statusCommitmentCall } from '../src/issuer-publication-journal.js';
import { createIssuerStatusReceiptStore } from '../src/issuer-status-receipt.js';
import { createMembershipIssuance, type MembershipConnection } from '../src/estate-membership-issuance.js';
import { createStatusSubmitter, noObserver, retainedObservation } from '../src/estate-membership-ports.js';
import { createScheduledPublication } from '../src/issuer-scheduled-publication.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const hash = (n: string) => ('0x' + n.repeat(64)) as Hex32;
const sha = (n: string) => 'sha256:' + n.repeat(64);
const owner = '0x1111111111111111111111111111111111111111';
const issuer = 'eip155:41:' + owner;
const observerId = 'eip155:42:0x' + 'b'.repeat(40);
const pin = { issuer: owner, resolver: '0x2222222222222222222222222222222222222222', chainId: 41, predicate: hash('1') } as const;
const member = '0x' + '3'.repeat(40);
const commitment = (head: Parameters<typeof statusCommitmentCall>[1]) => statusCommitmentCall(pin, head).commitment;
const opened: ReturnType<typeof sqliteVault>[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.sqlite.close(); });
const b64u = (b: ArrayBuffer | Uint8Array | string) => Buffer.from(b as never).toString('base64url');

/** A chain with a latest and a finalized view, an account nonce, and a sender that mines what it is given. */
function world() {
  const db = sqliteVault();
  opened.push(db);
  const chain = { time: 1_800_000_000_000, block: 1n, latest: hash('0'), final: hash('0'), nonce: 5n, mines: true, reverts: false, throws: false };
  const finalize = () => { chain.final = chain.latest; chain.block++; };
  const readFinal = async () => {
    if (chain.latest !== chain.final) throw Error('publication_not_final');
    return { block: chain.block, blockHash: hash('f'), observedAtMs: chain.time, freshUntilMs: chain.time + 60000, commitment: chain.final };
  };
  const send = vi.fn(async (call: { data: string }, nonce: bigint) => {
    if (chain.throws) throw Error('rpc');
    if (nonce !== chain.nonce) throw Error('the account has moved past the recorded nonce');
    if (!chain.mines) return;
    chain.nonce++;
    if (!chain.reverts) chain.latest = ('0x' + call.data.slice(-64)) as Hex32;
  });
  const submit = createStatusSubmitter({ profile: pin, vault: db.vault, now: () => chain.time, readFinal,
    chain: { latest: async () => chain.latest, nonce: async () => chain.nonce }, send });
  return { vault: db.vault, chain, finalize, readFinal, send, submit, pass: (ms: number) => { chain.time += ms; } };
}
// The only empty inventory the journal admits is the enrollment head; it is enough to exercise the ceremony.
const next = (): CredentialStatusHeadV1 => credentialStatusHead(issuer, 1, []);
const publication = (head = next()) => ({ operation: hash('a'), head, commitment: statusCommitmentCall(pin, head).commitment });

describe.runIf(sqliteAvailable)('submit: the issuer’s transaction ceremony', () => {
  it('sends the exact resolver call once, and is final only at a finalized block', async () => {
    const w = world(), p = publication();
    expect(await w.submit(p)).toBe('pending');
    expect(w.send).toHaveBeenCalledTimes(1);
    const [call, nonce] = w.send.mock.calls[0]!;
    expect(call).toEqual({ to: pin.resolver, value: 0n, data: statusCommitmentCall(pin, p.head).data });
    expect(nonce).toBe(5n);
    // Mined, not final: a second and a third submit read the chain and send nothing.
    expect(await w.submit(p)).toBe('pending');
    expect(await w.submit(p)).toBe('pending');
    expect(w.send).toHaveBeenCalledTimes(1);
    w.finalize();
    expect(await w.submit(p)).toBe('final');
    expect(w.send).toHaveBeenCalledTimes(1);
  });
  it('reads the chain once more after a send that resolved: an act final by then is final in the same call (spec 466 L12)', async () => {
    const w = world(), p = publication();
    // The sender resolves only once the operation is mined and the finalized view has reached it.
    w.send.mockImplementationOnce(async (call: { data: string }) => { w.chain.nonce++; w.chain.latest = ('0x' + call.data.slice(-64)) as Hex32; w.finalize(); });
    expect(await w.submit(p)).toBe('final');
    expect(w.send).toHaveBeenCalledTimes(1);
    // A sender that threw is uncertain: the chain is not read for a verdict in that call, and nothing is sent again.
    const u = world(), q = publication();
    u.chain.throws = true;
    expect(await u.submit(q)).toBe('pending');
    u.chain.throws = false;
    expect(await u.submit(q)).toBe('pending');
    expect(u.send).toHaveBeenCalledTimes(1);
  });

  it('looks an uncertain attempt up before any retry: the same nonce, not before the wait, and never a second effect', async () => {
    const w = world(), p = publication();
    w.chain.mines = false;                       // handed to the sender; nothing seen on chain yet
    expect(await w.submit(p)).toBe('pending');
    expect(await w.submit(p)).toBe('pending');
    w.pass(60_000);
    expect(await w.submit(p)).toBe('pending');
    expect(w.send).toHaveBeenCalledTimes(1);
    const kept = await w.vault.readStored(owner, 'vault:credential.publication:submission:' + hash('a'));
    expect(kept?.data).toMatchObject({ type: 'EstateStatusSubmissionV1', nonce: '5', attempts: 1, commitment: p.commitment });
    expect(JSON.stringify(kept?.data)).not.toContain(member.slice(2));
    w.pass(60_000);                              // two minutes: the SAME attempt may go again, under the same nonce
    w.chain.mines = true;
    expect(await w.submit(p)).toBe('pending');
    expect(w.send).toHaveBeenCalledTimes(2);
    expect(w.send.mock.calls[1]![1]).toBe(5n);
    expect(w.chain.nonce).toBe(6n);
    w.finalize();
    expect(await w.submit(p)).toBe('final');
  });
  it('does not send again when the sender failed without an answer', async () => {
    const w = world(), p = publication();
    w.chain.throws = true;
    expect(await w.submit(p)).toBe('pending');
    w.chain.throws = false;
    expect(await w.submit(p)).toBe('pending');
    expect(w.send).toHaveBeenCalledTimes(1);
  });
  it('starts a new attempt only after the first one’s nonce was consumed without the commitment, and holds after three', async () => {
    const w = world(), p = publication();
    w.chain.reverts = true;
    for (const attempts of [1, 2, 3]) {
      expect(await w.submit(p)).toBe('pending');
      expect(w.send).toHaveBeenCalledTimes(attempts);
      expect(w.send.mock.calls[attempts - 1]![1]).toBe(BigInt(4 + attempts));
    }
    expect(await w.submit(p)).toBe('pending');
    expect(w.send).toHaveBeenCalledTimes(3);
  });
  it('refuses a commitment that is not this head’s, and a recorded attempt for another commitment', async () => {
    const w = world(), p = publication();
    await expect(w.submit({ ...p, commitment: hash('9') })).rejects.toThrow('status_submission_mismatch');
    await w.vault.writeGuarded(owner, 'vault:credential.publication:submission:' + hash('a'),
      { type: 'EstateStatusSubmissionV1', issuer, operation: hash('a'), commitment: hash('9'), nonce: '5', attempts: 1, sentAtMs: 0 }, { expectRev: -1 });
    await expect(w.submit(p)).rejects.toThrow('status_submission_invalid');
    expect(w.send).not.toHaveBeenCalled();
  });
  it('lets one of two concurrent callers send', async () => {
    const w = world(), p = publication();
    expect(await Promise.all([w.submit(p), w.submit(p)])).toEqual(['pending', 'pending']);
    expect(w.send).toHaveBeenCalledTimes(1);
  });
});

describe('observe: an independent observer’s read-back, or nothing', () => {
  const head = next();
  const receipt = { type: 'IssuerStatusReadbackV1', issuer, sequence: 1 };
  it('is null with no observer, for another head’s read-back, and when the receipt store refuses it', async () => {
    expect(await noObserver(head)).toBeNull();
    const retain = vi.fn(async () => 'recorded' as const);
    expect(await retainedObservation({ issuer, receipts: { retain }, commitment, read: async () => null })(head)).toBeNull();
    expect(await retainedObservation({ issuer, receipts: { retain }, commitment, read: async () => ({ ...receipt, sequence: 2 }) })(head)).toBeNull();
    expect(await retainedObservation({ issuer, receipts: { retain }, commitment, read: async () => ({ ...receipt, issuer: 'eip155:41:0x' + '9'.repeat(40) }) })(head)).toBeNull();
    expect(await retainedObservation({ issuer: 'eip155:41:0x' + '9'.repeat(40), receipts: { retain }, commitment, read: async () => receipt })(head)).toBeNull();
    expect(retain).not.toHaveBeenCalled();
    const refused = retainedObservation({ issuer, receipts: { retain: async () => { throw Error('status_receipt_refused'); } }, commitment, read: async () => receipt });
    expect(await refused(head)).toBeNull();
    expect(await retainedObservation({ issuer, receipts: { retain }, commitment, read: async () => receipt })(head)).toBe(digest(receipt));
  });

  it('tells the observer only the issuer, the sequence and the opaque commitment', async () => {
    const asked: unknown[] = [];
    const observe = retainedObservation({ issuer, receipts: { retain: async () => 'recorded' as const }, commitment,
      read: async (question) => { asked.push(question); return receipt; } });
    expect(await observe(head)).toBe(digest(receipt));
    // Exactly three members. The head's count and inventory digest stay in the vault.
    expect(asked).toEqual([{ issuer, sequence: head.sequence, commitment: statusCommitmentCall(pin, head).commitment }]);
    expect(Object.keys(asked[0] as object)).toEqual(['issuer', 'sequence', 'commitment']);
    expect(JSON.stringify(asked)).not.toContain(head.inventoryDigest);
    expect(JSON.stringify(asked)).not.toContain('count');
    // A commitment that cannot be computed for this head is not asked about at all.
    const none = retainedObservation({ issuer, receipts: { retain: async () => 'recorded' as const }, commitment: () => { throw Error('invalid_status_head'); },
      read: async (question) => { asked.push(question); return receipt; } });
    expect(await none(head)).toBeNull();
    expect(asked).toHaveLength(1);
  });
});

describe.runIf(sqliteAvailable)('the three ports under the real journal, status acts and receipt store', () => {
  async function setup() {
    const w = world();
    const { vault, chain } = w;
    // What the separately operated observer says about a receipt, as the installation's `verifyObserver` reads it.
    const observer = { independent: true, sequence: 2, read: null as null | Record<string, unknown> };
    const verifyObserver: IssuerActOptions['verifyObserver'] = async (b) => ({ ...b, sequence: observer.sequence, observerRef: sha('c'),
      authenticated: true, independent: observer.independent, finalized: true, pending: false, observedAtMs: chain.time, freshUntilMs: chain.time + 60000 });
    const options: IssuerActOptions = {
      profile: pin, vault, now: () => chain.time, observerId, readFinal: w.readFinal, authorize: async () => true, verifyObserver,
      facets: ['issuer-key:vc-jose:pilot-connect-1', 'issuer-key:sd-jwt:pilot-connect-1'],
      authorizeInventory: async () => true, authorizeReservation: async () => true, authorizeStatus: async () => 'authorized',
    };
    const journal = createPublicationJournal(options);
    const genesis = credentialStatusHead(issuer, 1, []);
    await journal.begin(hash('e'), 0);
    chain.latest = statusCommitmentCall(pin, genesis).commitment;
    w.finalize();
    await journal.finalize(hash('e'), genesis);
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
    const badge = (c: MembershipConnection, slots: readonly { list: string; index: number }[]) =>
      ({ id: 'urn:test:' + c.operation, sub: c.member, nbf: c.observedAt, exp: c.observedAt + 1000, index: slots[0]!.index });
    const sign = async (document: object) => {
      const input = b64u(JSON.stringify({ alg: 'ES256', typ: 'vc+jwt' })) + '.' + b64u(JSON.stringify(document));
      return input + '.' + b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(input)));
    };
    const accept = vi.fn(async (_connection: MembershipConnection, _custody: unknown) => true);
    const receipts = createIssuerStatusReceiptStore({ vault, owner, chainId: 41, observerId, now: () => chain.time, authorize: async () => true, verifyObserver });
    const acts = createIssuerStatusActs(options);
    const service = createMembershipIssuance({
      acts, vault, now: () => chain.time,
      pins: { estate: 'pilot', chainId: 41, issuer: owner, publicKeyJwk: { kty, crv, x, y } },
      // The member row of the estate's table: its acceptance rule is asked about the credential the session was proved by.
      types: { member: { policyDigest: hash('3'), badge, interval: (c) => ({ from: Number(c.nbf), until: Number(c.exp) }),
        accept: async (connection, evidence) => evidence.kind === 'custody-session' && accept(connection, evidence.custody) } },
    });
    // The operator's clock: the only caller of the transaction ceremony and of the observer.
    const publication = createScheduledPublication({ acts, finalizedHead: () => journal.readFinalizedHead(issuer), vault, issuer: owner, chainId: 41,
      now: () => chain.time, periodMs: 3_600_000, submit: w.submit, observe: retainedObservation({ issuer, receipts, commitment, read: async () => observer.read }) });
    const at = () => Math.floor(chain.time / 1000);
    const custody = { kind: 'eoa' as const, address: '0x' + '7'.repeat(40) };
    const propose = () => ({ member, custody, operation: hash('a'), observedAt: at(), expiresAt: at() + 300 });
    const readback = (sequence: number) => ({ type: 'IssuerStatusReadbackV1', issuer, sequence, revisionDigest: sha('1'),
      listDigests: { revocation: sha('2'), suspension: sha('3'), token: sha('4') }, issuedAt: at() - 10, expiresAt: at() + 600, observedAtMs: chain.time });
    return { ...w, service, publication, sign, badge, accept, observer, propose, readback, custody };
  }

  it('refuses a person whose credential does not custody their agent, and reserves nothing for them', async () => {
    const s = await setup();
    s.accept.mockResolvedValueOnce(false);
    await expect(s.service.open(s.propose())).rejects.toThrow('membership_not_accepted');
    expect(await s.service.approval(hash('a'))).toBeNull();
    await expect(s.service.open({ ...s.propose(), custody: { kind: 'eoa', address: '0xnot' } as never })).rejects.toThrow('membership_connection_invalid');
    await expect(s.service.open({ ...s.propose(), custody: { kind: 'eoa', address: s.custody.address, digest: hash('1') } as never })).rejects.toThrow('membership_connection_invalid');
    expect(s.accept).toHaveBeenCalledTimes(1);
  });
  it('asks the member rule about the credential the session was proved by, and keeps it for the approver', async () => {
    const s = await setup();
    await s.service.open(s.propose());
    expect(s.accept).toHaveBeenCalledWith(expect.objectContaining({ estate: 'pilot', chainId: 41, member }), s.custody);
    expect((await s.service.approval(hash('a')))?.custody).toEqual(s.custody);
  });
  it('sends the commitment once across ticks, never for an issuance, and delivers nothing the observer has not independently confirmed', async () => {
    const s = await setup();
    const o = await s.service.open(s.propose());
    if (o.state !== 'open') throw Error();
    const credential = await s.sign(s.badge(o.connection, o.slots));
    const pending = { state: 'pending', operation: hash('a') };
    // The issuance itself: kept in the vault, nothing sent, nothing delivered (no publication is confirmed yet).
    expect(await s.service.record({ operation: hash('a'), credential })).toEqual(pending);
    expect(await s.service.advance(hash('a'))).toEqual(pending);
    expect(s.send).not.toHaveBeenCalled();
    // The scheduled act sends the commitment. Repeated ticks while it is not final send nothing more.
    expect(await s.publication.tick()).toEqual({ state: 'pending', inFlight: true });
    // Between two ticks the clock asks again (spec 466 L12): the same act, nothing sent, still awaiting the chain.
    expect(await s.publication.confirm()).toEqual({ state: 'pending', inFlight: true });
    expect(await s.publication.tick()).toEqual({ state: 'pending', inFlight: true });
    expect(await s.service.advance(hash('a'))).toEqual(pending);
    expect(s.send).toHaveBeenCalledTimes(1);          // two ticks, a run between them and three advances, one transaction
    s.finalize();
    expect(await s.publication.tick()).toEqual({ state: 'published', sequence: 2 });   // final, and no observer has spoken
    expect(await s.service.advance(hash('a'))).toEqual(pending);
    // The observer read another publication: not this head's.
    s.observer.read = s.readback(1);
    expect(await s.publication.tick()).toEqual({ state: 'published', sequence: 2 });
    expect(await s.service.advance(hash('a'))).toEqual(pending);
    // The observer's evidence does not verify as independent of the issuer's operator.
    s.observer.read = s.readback(2);
    s.observer.independent = false;
    expect(await s.publication.tick()).toEqual({ state: 'published', sequence: 2 });
    expect(await s.service.advance(hash('a'))).toEqual(pending);
    // The observer's live evidence is for another sequence than its receipt.
    s.observer.independent = true; s.observer.sequence = 3;
    expect(await s.publication.tick()).toEqual({ state: 'published', sequence: 2 });
    expect(await s.service.advance(hash('a'))).toEqual(pending);
    s.observer.sequence = 2;
    expect(await s.publication.tick()).toEqual({ state: 'observed', sequence: 2 });
    expect(await s.service.advance(hash('a'))).toEqual({ state: 'delivered', operation: hash('a'), credential });
    expect(s.send).toHaveBeenCalledTimes(1);
  });
});
