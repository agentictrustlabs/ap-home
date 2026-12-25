// BOTH ROWS OF THE ESTATE'S CREDENTIAL TYPE TABLE, END TO END (Ring 0 spec 465 D1, §6.3).
//
// Real code at every station, fakes only at the edges an operator supplies:
//   the Home's route actions (`estateCredentialActions`) → the runtime's issuer (`createMembershipIssuer`) → the
//   private endpoint of the operator's host (`estateMembershipHost`, over the vault's own encrypted store on
//   node:sqlite and the real status acts) → the approver's reads (`membershipApproverReads`) → the authority's badge
//   and evidence checks (`checkEstateBadge`, `checkEstateBadgeEvidence`) → a real ES256 signature → delivery → the
//   holder's verifier (`createEstateCredentialVerifier`) → the holder's record, under the row's record key.
// Faked: the chain's finality read, the observer, the custody read, the mailbox receipt verifier (a table of receipts
// standing for the challenge service's signature) and each party's own single-use ledger.
import { describe, expect, it, vi } from 'vitest';
import {
  buildStatusListCredential, createStatusBitstring, credentialDigestOf, credentialStatusHead, encodeStatusList, issueVcJwt,
  type Hex32, type IssueVcJwtOptions, type VcJwtIssuerFacet,
} from '@agenticprimitives/verifiable-credentials';
import { createPublicationJournal, statusCommitmentCall } from '../../vault/src/issuer-publication-journal.js';
import { createIssuerStatusReceiptStore } from '../../vault/src/issuer-status-receipt.js';
import { retainedObservation } from '../../vault/src/estate-membership-ports.js';
import type { IssuerActOptions } from '../../vault/src/credential-status-acts.js';
import { sqliteAvailable, sqliteVault } from '../../vault/test/support/sqlite-vault.js';
import { estateMembershipHost, membershipApproverReads } from '../../../scripts/lib/estate-membership-host.mts';
import { createMembershipIssuer, membershipHarness, type MembershipIssuerSettings } from '../src/estate-membership-issuer';
import { estateCredentialActions, type MembershipHomePorts } from '../src/estate-membership-home';
import { createEstateCredentialVerifier, type MembershipExpectation, type MembershipRecordV1 } from '../src/estate-membership';
import { checkEstateBadge, checkEstateBadgeEvidence } from '../src/evidence/estate-badge';
import {
  ESTATE_CREDENTIAL_TYPES, ESTATE_VC_FACET_CREDENTIAL_TYPES, type EstateCredentialTypeRow, type MailboxReceiptLedger, type VerifyMailboxReceipt,
} from '../src/estate-credential-types';
import type { EstateCredentialResults, MembershipExport, MembershipView } from '@ap-home/shared/estate-membership';

const hash = (n: string) => ('0x' + n.repeat(64)) as Hex32;
const sha = (n: string) => 'sha256:' + n.repeat(64);
const owner = '0x1111111111111111111111111111111111111111' as const;
const chainId = 41;
const issuer = 'eip155:41:' + owner;
const homeOrigin = 'https://home.example';
const issuerDid = 'did:web:home.example:a:' + owner;
const facets = ['issuer-key:vc-jose:pilot-connect-1', 'issuer-key:sd-jwt:pilot-connect-1'] as const;
const settings: MembershipIssuerSettings = { estate: 'pilot', estateName: 'Pilot', homeOrigin, chainId, issuer: owner, keyId: facets[0], akcsKeyId: 'key-1' };
const member = ('0x' + '3'.repeat(40)) as `0x${string}`, stranger = ('0x' + '4'.repeat(40)) as `0x${string}`;
const custody = { kind: 'eoa' as const, address: ('0x' + '7'.repeat(40)) as `0x${string}` };
const audience = 'estate-issuance';
const token = 't'.repeat(43);
const jws = (n: string) => ['aGVhZGVy', Buffer.from(n).toString('base64url'), 'c2ln'].join('.');

/** A single-use ledger as each party keeps its own. */
function ledger(): MailboxReceiptLedger & { spent: Map<string, string> } {
  const spent = new Map<string, string>();
  return { spent, claim: async (jti, operation) => { if (!spent.has(jti)) spent.set(jti, operation); return spent.get(jti) === operation; } };
}

async function world(options: { mailbox?: boolean } = {}) {
  const { vault, sqlite } = sqliteVault();
  let time = 1_800_000_000_000;
  const sec = () => Math.floor(time / 1000);
  let block = 1n, commitment = hash('0');
  const pin = { issuer: owner, resolver: '0x2222222222222222222222222222222222222222', chainId, predicate: hash('1') } as const;
  const observerId = 'eip155:42:0x' + 'b'.repeat(40);
  const verifyObserver: IssuerActOptions['verifyObserver'] = async (b) => ({ ...b, observerRef: sha('c'), authenticated: true,
    independent: true, finalized: true, pending: false, observedAtMs: time, freshUntilMs: time + 60000 });
  const status: IssuerActOptions = {
    profile: pin, vault, now: () => time, observerId,
    readFinal: async () => ({ block, blockHash: hash('f'), observedAtMs: time, freshUntilMs: time + 60000, commitment }),
    authorize: async () => true, verifyObserver, facets,
    authorizeInventory: async () => true, authorizeReservation: async () => true, authorizeStatus: async () => 'authorized',
  };
  const journal = createPublicationJournal(status);
  const genesis = credentialStatusHead(issuer, 1, []);
  await journal.begin(hash('e'), 0);
  commitment = statusCommitmentCall(pin, genesis).commitment; block++;
  await journal.finalize(hash('e'), genesis);
  const statusReceipts = createIssuerStatusReceiptStore({ vault, owner, chainId, observerId, now: () => time, authorize: async () => true, verifyObserver });
  const observe = retainedObservation({ issuer, receipts: statusReceipts, commitment: (head) => statusCommitmentCall(pin, head).commitment, read: async (head) => ({ type: 'IssuerStatusReadbackV1', issuer, sequence: head.sequence,
    revisionDigest: sha('1'), listDigests: { revocation: sha('2'), suspension: sha('3'), token: sha('4') }, issuedAt: sec() - 10, expiresAt: sec() + 600, observedAtMs: time }) });

  // The issuing key. Only a test mints one; production signs in the estate's key service under bound evidence.
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  const publicKeyJwk = { kty, crv, x, y };
  const facet: VcJwtIssuerFacet = { subjectAgent: owner, keyId: facets[0], suite: 'es256-vc-jose', publicKeyJwk, credentialTypes: [...ESTATE_VC_FACET_CREDENTIAL_TYPES] } as never;
  const signer: IssueVcJwtOptions['signer'] = { alg: 'ES256',
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)) };

  // The mailbox challenge service, as a table: what each receipt says. The verifier is the port every layer is given.
  const issued = new Map<string, { agent: string; checkedAt: number; jti: string }>();
  const confirm = (name: string, agent: string, jti = (name + 'j'.repeat(22)).slice(0, 22), checkedAt = sec()) => { issued.set(jws(name), { agent, checkedAt, jti }); return jws(name); };
  const verifyMailboxReceipt = vi.fn<VerifyMailboxReceipt>(async (receipt, expected) => {
    const r = issued.get(receipt);
    if (!r) return { ok: false, reason: 'signature' };
    if (expected.estate !== 'pilot' || expected.origin !== homeOrigin || expected.audience !== audience) return { ok: false, reason: 'audience' };
    if (r.agent !== expected.agent) return { ok: false, reason: 'agent' };
    if (expected.now >= r.checkedAt + 300) return { ok: false, reason: 'expired' };
    return { ok: true, addressCommitment: 'c'.repeat(43), jti: r.jti, checkedAt: r.checkedAt };
  });

  const world = { custodies: true };
  const acceptMember = vi.fn(async () => world.custodies);
  const submit = vi.fn(async (p: { commitment: Hex32 }) => { commitment = p.commitment; block++; return 'final' as const; });
  const host = estateMembershipHost(settings, { ...status, acceptMember, submit, observe, periodMs: 3_600_000, publicKeyJwk,
    ...(options.mailbox === false ? {} : { mailbox: { audience, verifyMailboxReceipt } }) },
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex'));
  const calls: string[] = [];
  const harness = membershipHarness({ fetch: async (request) => { calls.push(new URL(request.url).pathname.split('/').pop()!); return host.endpoint(request); } }, token);

  // The approver and the authority: each with its OWN verifier binding and its OWN ledger.
  const approverLedger = ledger(), authorityLedger = ledger();
  const approver = membershipApproverReads(host, { custody: { isCustodian: async () => world.custodies, hasPasskey: async () => false },
    facet: async () => facet, now: sec, mailbox: { origin: homeOrigin, audience, verifyMailboxReceipt, receipts: approverLedger } });
  const signed: string[] = [];
  const sign = vi.fn(async (order: Parameters<typeof checkEstateBadge>[0], credential: Record<string, unknown>, live: VcJwtIssuerFacet) => {
    const row = Object.values(ESTATE_CREDENTIAL_TYPES).find((r) => r.typeId === order.credentialType)!;
    const approval = { connection: await approver.readConnection(order), badge: await approver.readApprovedBadge(order) };
    const policy = { estate: 'pilot', homeOrigin, ...row.profile(homeOrigin).pins, publicKeyJwk };
    const checked = checkEstateBadge(order, chainId, policy, approval, sec());
    await checkEstateBadgeEvidence(order, chainId, policy, approval, { mailbox: { origin: homeOrigin, audience, verifyMailboxReceipt, receipts: authorityLedger } }, sec());
    if (checked.credentialDigest !== credentialDigestOf(credential)) throw Error('estate_badge_changed');
    signed.push(row.key);
    return { jwt: await issueVcJwt(credential, { facet: live, signer }), digest: checked.credentialDigest };
  });
  const runtime = createMembershipIssuer({ settings, now: () => time, harness, facet: async () => facet, sign });

  // The holder's side: the Home's own verifier per row, and her vault as a map of record key → record.
  const listFacet = { ...facet, credentialTypes: [...ESTATE_VC_FACET_CREDENTIAL_TYPES, 'BitstringStatusListCredential'] } as VcJwtIssuerFacet;
  const iso = (s: number) => new Date(time + s * 1000).toISOString();
  const accreditedFor: string[] = [];
  const verifier = (row: EstateCredentialTypeRow) => createEstateCredentialVerifier(row, {
    now: () => time, resolveFacet: async () => ({ ok: true, facet: listFacet }),
    fetchStatusList: async (url) => issueVcJwt(buildStatusListCredential({ issuerDid, listId: url, purpose: url.includes('/revocation/') ? 'revocation' : 'suspension',
      encodedList: await encodeStatusList(createStatusBitstring()), validFrom: iso(-1), validUntil: iso(300) }), { facet: listFacet, signer }),
    accredited: async (q) => { accreditedFor.push(q.typeId); return q.issuer === owner && q.definitionDigest === row.profile(homeOrigin).pins.definitionDigest; },
  });
  const records = new Map<string, MembershipRecordV1>();
  const expected = (who: `0x${string}`): MembershipExpectation => ({ homeOrigin, issuerDid, chainId, member: who });
  const portsFor = (who: `0x${string}`) => (row: EstateCredentialTypeRow, receipt: string | undefined): MembershipHomePorts => ({
    estate: 'pilot', expected: expected(who), now: () => time, verify: verifier(row),
    read: async () => records.get(who + ' ' + row.holderRecord) ?? null,
    write: async (next) => { records.set(who + ' ' + row.holderRecord, next); },
    issuer: runtime, custody, row, ...(receipt ? { receipt } : {}),
  });
  const act = (command: object, who = member) => estateCredentialActions(portsFor(who), command);
  const results = async (command: object, who = member) => (await act(command, who) as EstateCredentialResults).results;
  const body = (credential: string) => JSON.parse(Buffer.from(credential.split('.')[1]!, 'base64url').toString());
  return { host, vault, act, results, records, confirm, verifyMailboxReceipt, acceptMember, sign, signed, calls, world, approverLedger, authorityLedger,
    accreditedFor, verifier, expected, body, submit, pass: (ms: number) => { time += ms; }, sec, close: () => sqlite.close() };
}

describe.runIf(sqliteAvailable)('the estate’s two credential types through one issuance path', () => {
  it('issues, delivers, verifies and keeps Email Verified under its own record, beside Estate Member under its own', async () => {
    const w = await world();
    await w.host.publication.tick();
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    const out = await w.results({ action: 'connect', types: ['member', 'email'], receipt });
    expect(out).toEqual({ member: expect.objectContaining({ held: true, standing: 'valid', issuer: issuerDid }),
      email: expect.objectContaining({ held: true, standing: 'valid', issuer: issuerDid }) });
    expect(w.signed).toEqual(['member', 'email']);

    // Saved under the row's record key, in the row's record type; the member record is the one it always was.
    const kept = w.records.get(member + ' credential.estate-email:home')!;
    expect(kept).toMatchObject({ type: 'ap.home-estate-email.v1', revision: 0, subject: 'eip155:41:' + member, estate: 'pilot', origin: homeOrigin,
      held: { format: 'vc+jwt' } });
    expect(w.records.get(member + ' credential.membership:home')).toMatchObject({ type: 'ap.home-estate-membership.v1', revision: 0 });
    expect([...w.records.keys()].sort()).toEqual([member + ' credential.estate-email:home', member + ' credential.membership:home']);

    // The delivered credential: the email row's document, signed by the estate's one issuer, with no address in it.
    const vc = w.body(kept.held!.credential);
    expect(vc).toMatchObject({ type: ['VerifiableCredential', 'urn:ap:EstateEmailVerified'], issuer: issuerDid, holder: 'eip155:41:' + member,
      credentialSubject: { mailboxVerified: true } });
    expect(Object.keys(vc.credentialSubject)).toEqual(['mailboxVerified']);
    expect(Date.parse(vc.validUntil) - Date.parse(vc.validFrom)).toBe(2_592_000_000);
    expect(JSON.stringify(vc)).not.toContain(receipt);
    expect(w.body(w.records.get(member + ' credential.membership:home')!.held!.credential).type).toEqual(['VerifiableCredential', 'OpenBadgeCredential']);
    // The holder's own verifier accepts each under its own row only.
    expect(await w.verifier(ESTATE_CREDENTIAL_TYPES.email)(kept.held!.credential, w.expected(member))).toBe('valid');
    expect(await w.verifier(ESTATE_CREDENTIAL_TYPES.member)(kept.held!.credential, w.expected(member))).toBe('unknown');
    expect(await w.verifier(ESTATE_CREDENTIAL_TYPES.email)(kept.held!.credential, w.expected(stranger))).toBe('unknown');
    expect(new Set(w.accreditedFor)).toEqual(new Set(['urn:ap:EstateMembership', 'urn:ap:EstateEmailVerified']));

    // The receipt was verified by the host, the approver and the authority, and spent once in each one's own ledger
    // for the one issuance. The issuer vault's record of the spend names no member and no address.
    expect(w.verifyMailboxReceipt.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(w.approverLedger.spent.size).toBe(1);
    expect([...w.approverLedger.spent]).toEqual([...w.authorityLedger.spent]);
    const [jti, operation] = [...w.approverLedger.spent][0]!;
    expect(await w.host.service.receipts.claim(jti, operation, w.sec() + 300)).toBe(true);
    expect(await w.host.service.receipts.claim(jti, hash('9'), w.sec() + 300)).toBe(false);
    // Issuance stayed silent: the only commitment is the clock's.
    expect(w.submit).toHaveBeenCalledTimes(0);

    // Held now: status and export per type, and a second connect asks nobody.
    const asked = w.calls.length;
    expect(await w.results({ action: 'connect', types: ['email', 'member'], receipt })).toMatchObject({ email: { held: true, standing: 'valid' }, member: { held: true, standing: 'valid' } });
    expect(w.calls.length).toBe(asked);
    const exported = await w.results({ action: 'export', types: ['email'] }) as { email: MembershipExport };
    expect(exported.email).toMatchObject({ format: 'vc+jwt', mediaType: 'application/vc+jwt', credential: kept.held!.credential });
    expect(exported.email.verify.definition).toBe(homeOrigin + '/types/' + ESTATE_CREDENTIAL_TYPES.email.profile(homeOrigin).pins.definitionDigest + '.json');
    w.close();
  });

  it('today’s caller is unchanged: no `types`, one member view, no email record and no mailbox question', async () => {
    const w = await world();
    await w.host.publication.tick();
    const view = await w.act({ action: 'connect' }) as MembershipView;
    expect(view).toMatchObject({ held: true, standing: 'valid' });
    expect('results' in view).toBe(false);
    expect([...w.records.keys()]).toEqual([member + ' credential.membership:home']);
    expect(w.verifyMailboxReceipt).not.toHaveBeenCalled();
    expect(w.calls).toEqual(['open', 'record']);
    await expect(w.act({ action: 'connect', receipt: w.confirm('alice', 'eip155:41:' + member) })).rejects.toThrow('invalid_action');
    for (const bad of [{ action: 'connect', types: [] }, { action: 'connect', types: ['phone'] }, { action: 'connect', types: ['email', 'email'] },
      { action: 'status', types: ['email'], receipt: 'aGVhZGVy.cGF5bG9hZA.c2ln' }, { action: 'connect', types: ['email'], receipt: 'no' }, { action: 'connect', types: 'email' }])
      await expect(w.act(bad)).rejects.toThrow('invalid_action');
    w.close();
  });

  it('custody of the agent is not a mailbox: with no receipt nothing is asked, and the member type still issues', async () => {
    const w = await world();
    await w.host.publication.tick();
    expect(await w.results({ action: 'connect', types: ['email'] })).toEqual({ email: { held: false } });
    expect(w.calls).toEqual([]);
    expect(await w.results({ action: 'connect', types: ['member', 'email'] })).toMatchObject({ member: { held: true, standing: 'valid' }, email: { held: false } });
    expect(w.signed).toEqual(['member']);
    expect(await w.results({ action: 'export', types: ['member', 'email'] })).toMatchObject({ member: { format: 'vc+jwt' }, email: { error: 'not_exportable' } });
    w.close();
  });

  it('the host refuses, and reserves nothing, for an unknown, expired or another agent’s receipt', async () => {
    const w = await world();
    await w.host.publication.tick();
    const cases = [
      jws('never-issued'),
      w.confirm('other', 'eip155:41:' + stranger),
      w.confirm('old', 'eip155:41:' + member, 'o'.repeat(22), w.sec() - 300),
      w.confirm('future', 'eip155:41:' + member, 'f'.repeat(22), w.sec() + 60),
    ];
    for (const receipt of cases) {
      expect(await w.results({ action: 'connect', types: ['email'], receipt })).toEqual({ email: { held: false } });
      expect(await w.vault.readStored(owner, 'vault:credential.publication:delivery:email:' + member)).toBeNull();
    }
    expect(w.calls.every((c) => c === 'open')).toBe(true);
    expect(w.sign).not.toHaveBeenCalled();
    expect(w.records.size).toBe(0);
    // The same person with a receipt of her own is issued.
    expect(await w.results({ action: 'connect', types: ['email'], receipt: w.confirm('alice', 'eip155:41:' + member) })).toMatchObject({ email: { held: true, standing: 'valid' } });
    w.close();
  });

  it('the host refuses a receipt id that another issuance spent, even presented as fresh', async () => {
    const w = await world();
    await w.host.publication.tick();
    const first = w.confirm('alice', 'eip155:41:' + member, 'r'.repeat(22));
    expect(await w.results({ action: 'connect', types: ['email'], receipt: first })).toMatchObject({ email: { held: true } });
    // Another person's fresh-looking receipt carrying the id already spent.
    const replay = w.confirm('bob', 'eip155:41:' + stranger, 'r'.repeat(22));
    expect(await w.results({ action: 'connect', types: ['email'], receipt: replay }, stranger)).toEqual({ email: { held: false } });
    expect(await w.vault.readStored(owner, 'vault:credential.publication:delivery:email:' + stranger)).toBeNull();
    expect(w.signed).toEqual(['email']);
    w.close();
  });

  it('a host with no mailbox verifier does not issue Email Verified at all, and still issues Estate Member', async () => {
    const w = await world({ mailbox: false });
    await w.host.publication.tick();
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    expect(await w.results({ action: 'connect', types: ['member', 'email'], receipt })).toMatchObject({ member: { held: true, standing: 'valid' }, email: { held: false } });
    expect(w.signed).toEqual(['member']);
    w.close();
  });

  it('the member row still needs custody now, and a mailbox receipt is not a substitute for it', async () => {
    const w = await world();
    await w.host.publication.tick();
    w.world.custodies = false;
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    expect(await w.results({ action: 'connect', types: ['member', 'email'], receipt })).toMatchObject({ member: { held: false }, email: { held: true, standing: 'valid' } });
    expect(w.signed).toEqual(['email']);
    w.close();
  });
});
