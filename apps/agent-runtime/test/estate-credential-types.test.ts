// The estate issuer's credential type table (Ring 0 spec 465 D1, §6.3 rule 7).
// 1. GOLDEN: the member row reproduces, byte for byte, what the code issued before the table existed. The fixture was
//    captured from that code (commit 1829b954) and is never regenerated from this one.
// 2. The email row: what it is, what its subject carries, and its evidence check's refusals.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  bitstringStatusEntries, checkIssuanceProfile, credentialDigestOf, credentialProfileDigests, isCredentialTypeDefinitionV1,
} from '@agenticprimitives/verifiable-credentials';
import { nameOwnedNow } from '../src/evidence/operator-chain';
import { estateIssuerCredentialTypes } from '@ap-home/shared/estate-issuer-names';
import { APP_CREDENTIAL_SCOPES } from '@ap-home/shared';
import {
  ESTATE_CREDENTIAL_ROWS, ESTATE_CREDENTIAL_TYPES, estateCredentialKeysAt, estateCredentialRowsAt, estateVcFacetCredentialTypes, estateCredentialTypeById,
  type EstateEvidenceOrder, type EstateEvidencePorts, type MailboxReceiptLedger,
} from '../src/estate-credential-types';
import { estateCredential, membershipBadge, type MembershipIssuerSettings } from '../src/estate-membership-issuer';
import { buildEstateMembership, estateMembershipProfile } from '../src/estate-membership';
import { membershipOperation } from '../src/estate-membership-home';
import { REQUIRED_SCOPES } from '../src/interactions-do';

const golden = JSON.parse(readFileSync(new URL('./fixtures/estate-member-golden.json', import.meta.url), 'utf8')) as {
  settings: MembershipIssuerSettings; connection: { member: string; operation: string; observedAt: number };
  slots: { list: string; index: number }[]; schema: string; definition: string; policy: string;
  pins: { definitionDigest: string; policyDigest: string }; unsignedCredential: string; credentialDigest: string;
  connectionOperation: string; attemptOperation: string;
};
const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const { member, email } = ESTATE_CREDENTIAL_TYPES;

const FAITHNET = 'https://www.faithnet.me';

describe('GOLDEN: the member credential is unchanged by the table', () => {
  it('the member row builds the same schema, definition, policy, digests and unsigned credential bytes as before', () => {
    const { settings, connection, slots } = golden;
    const profile = member.profile(settings.homeOrigin);
    expect(JSON.stringify(profile.schema)).toBe(golden.schema);
    expect(JSON.stringify(profile.definition)).toBe(golden.definition);
    expect(JSON.stringify(profile.policy)).toBe(golden.policy);
    expect(profile.pins).toEqual(golden.pins);
    // `issueVcJwt` signs JSON.stringify of this object, so the member order of the keys is part of the bytes.
    const viaRow = estateCredential(member, settings, connection, slots);
    expect(JSON.stringify(viaRow)).toBe(golden.unsignedCredential);
    expect(credentialDigestOf(viaRow)).toBe(golden.credentialDigest);
    // The names the rest of the code still calls are the same row.
    expect(JSON.stringify(membershipBadge(settings, connection, slots))).toBe(golden.unsignedCredential);
    expect(JSON.stringify(estateMembershipProfile(settings.homeOrigin).policy)).toBe(golden.policy);
    const direct = buildEstateMembership({ homeOrigin: settings.homeOrigin, issuerDid: 'did:web:home.example:a:' + settings.issuer,
      estateName: settings.estateName, chainId: settings.chainId, member: connection.member, id: 'bbbbbbbb-bbbb-8bbb-bbbb-bbbbbbbbbbbb',
      from: connection.observedAt, credentialStatus: (JSON.parse(golden.unsignedCredential) as { credentialStatus: { statusPurpose: string }[] }).credentialStatus });
    expect(JSON.stringify(direct)).toBe(golden.unsignedCredential);
  });
  it('the member row’s operation digests are unchanged, so a connection in flight resumes', () => {
    const expected = { homeOrigin: golden.settings.homeOrigin, issuerDid: 'did:web:home.example:a:' + golden.settings.issuer, chainId: 22, member: golden.connection.member };
    expect(membershipOperation('hope', expected, 0)).toBe(golden.connectionOperation);
    expect(membershipOperation('hope', expected, 0, member)).toBe(golden.connectionOperation);
    expect(membershipOperation('hope', expected, 0, email)).not.toBe(golden.connectionOperation);
  });
  it('the member row is what the code named by literals', () => {
    expect(member).toMatchObject({ key: 'member', typeId: 'urn:ap:EstateMembership', vcTypes: ['OpenBadgeCredential'], signedType: 'OpenBadgeCredential',
      achievementType: 'Membership', ruleId: 'custody-now-v1', evidenceKind: 'custody-session', assurance: 'estate-roster',
      holderRecord: 'credential.membership:home', holderRecordType: 'ap.home-estate-membership.v1', holderFlag: 'estateMembership',
      lifetimeSeconds: 365 * 24 * 60 * 60, facetCredentialTypes: ['OpenBadgeCredential', 'urn:ap:EstateMembership'] });
  });
});

describe('the table', () => {
  it('is frozen, keyed by type, and finds a row by its type id', () => {
    expect(Object.isFrozen(ESTATE_CREDENTIAL_TYPES) && Object.isFrozen(member) && Object.isFrozen(email)).toBe(true);
    expect(ESTATE_CREDENTIAL_ROWS.map((r) => r.key)).toEqual(['member', 'email', 'name']);
    expect(estateCredentialTypeById('urn:ap:EstateMembership')).toBe(member);
    expect(estateCredentialTypeById('urn:ap:EstateEmailVerified')).toBe(email);
    expect(estateCredentialTypeById('OpenBadgeCredential')).toBeNull();
    expect(new Set(ESTATE_CREDENTIAL_ROWS.map((r) => r.holderRecord)).size).toBe(3);
    expect(new Set(ESTATE_CREDENTIAL_ROWS.map((r) => r.profile('https://home.example').pins.policyDigest)).size).toBe(3);
  });
  it('the vc+jwt facet names every type its Home issues, so a facet anchored once covers them', () => {
    expect(estateVcFacetCredentialTypes(undefined)).toEqual(['OpenBadgeCredential', 'urn:ap:EstateMembership', 'urn:ap:EstateEmailVerified']);
    expect(estateIssuerCredentialTypes(undefined)['es256-vc-jose']).toEqual(estateVcFacetCredentialTypes(undefined));
    for (const home of ['https://home.example', FAITHNET]) for (const row of estateCredentialRowsAt(home)) {
      expect(row.facetCredentialTypes.every((t) => estateVcFacetCredentialTypes(home).includes(t))).toBe(true);
      // Core signs a credential only when every type beyond VerifiableCredential is in the facet's list.
      expect(row.vcTypes.every((t) => estateVcFacetCredentialTypes(home).includes(t))).toBe(true);
    }
  });
  it('each holder record has its own additive grant scope, and none is required', () => {
    for (const row of [member, email]) {
      expect(APP_CREDENTIAL_SCOPES as readonly string[]).toContain('vault:' + row.holderRecord);
      expect(REQUIRED_SCOPES as readonly string[]).not.toContain('vault:' + row.holderRecord);
    }
    expect('vault:' + email.holderRecord).toBe('vault:credential.estate-email:home');
  });
});

describe('the name row', () => {
  const name = ESTATE_CREDENTIAL_TYPES.name;
  const input = { homeOrigin: FAITHNET, issuerDid: 'did:web:www.faithnet.me:a:' + hex('1'), estateName: 'Faithnet', chainId: 34348, member: hex('2'),
    id: 'ec1b52fd-a4ab-46d3-b205-95fc4ec8a708', from: 1_800_000_000, name: 'ruth-2.me',
    credentialStatus: bitstringStatusEntries({ index: 7, revocationList: FAITHNET + '/status/k/revocation/0', suspensionList: FAITHNET + '/status/k/suspension/0' }) };
  it('is issued only by a Home with a registry row; every other Home keeps exactly the two types it had', () => {
    expect(estateCredentialRowsAt(FAITHNET).map((r) => r.key)).toEqual(['member', 'email', 'name']);
    expect(estateVcFacetCredentialTypes(FAITHNET)).toEqual(['OpenBadgeCredential', 'urn:ap:EstateMembership', 'urn:ap:EstateEmailVerified', 'urn:ap:EstateNameRegistered']);
    for (const other of [undefined, 'https://home.example', 'https://ap1-estate.agenticprimitives.net', FAITHNET + '/']) {
      expect(estateCredentialKeysAt(other)).toEqual(['member', 'email']);
      expect(estateVcFacetCredentialTypes(other)).toEqual(['OpenBadgeCredential', 'urn:ap:EstateMembership', 'urn:ap:EstateEmailVerified']);
    }
  });
  it('is kept beside received credentials, which every grant already covers', () => {
    expect(name.holderRecord.startsWith('credential.received:')).toBe(true);
    expect(APP_CREDENTIAL_SCOPES as readonly string[]).toContain('vault:credential.received:*');
  });
  it('states one name for seven days, and is recognised only as exactly that document', () => {
    const vc = name.build(input);
    expect(vc).toMatchObject({ type: ['VerifiableCredential', 'urn:ap:EstateNameRegistered'], credentialSubject: { name: 'ruth-2.me' }, holder: 'eip155:34348:' + hex('2') });
    const at = name.interval(vc)!;
    expect(at.until - at.from).toBe(7 * 86_400);
    expect(name.matches(vc, input)).toBe(true);
    expect(name.matches(vc, { ...input, member: hex('3') })).toBe(false);
    expect(name.matches({ ...vc, credentialSubject: { name: 'ruth-2.me', admin: true } }, input)).toBe(false);
    expect(email.matches(vc, input)).toBe(false);
    for (const bad of [undefined, '', 'ruth.org', 'a.b.me', 'Ruth.me', '-ruth.me', '.me']) expect(() => name.build({ ...input, name: bad })).toThrow();
  });
  it('is issued only on this layer\'s own reading of the registry', async () => {
    const order = { estate: 'faithnet', chainId: 34348, member: hex('2'), operation: '0x' + '4'.repeat(64), observedAt: 1_800_000_000, evidence: { kind: 'name-ownership', receipt: 'ruth-2.me' } };
    const asked: unknown[] = [];
    const ports = { now: () => 1_800_000_001, ownsName: async (o: { member: string }, n: string) => { asked.push([o.member, n]); return true; } };
    expect(await name.evidence(order, ports)).toBe(true);
    expect(asked).toEqual([[hex('2'), 'ruth-2.me']]);
    expect(await name.evidence(order, { now: ports.now })).toEqual({ refused: 'name_reader_absent' });
    expect(await name.evidence(order, { ...ports, ownsName: async () => false })).toEqual({ refused: 'name_not_owned' });
    expect(await name.evidence(order, { ...ports, ownsName: async () => { throw Error('rpc'); } })).toEqual({ refused: 'name_check_failed' });
    for (const evidence of [{ kind: 'mailbox-challenge', receipt: 'ruth-2.me' }, { kind: 'name-ownership', receipt: 'ruth.org' }, null])
      expect(await name.evidence({ ...order, evidence }, ports)).toEqual({ refused: 'name_evidence_missing' });
  });
  it('asks the estate\'s own registry, for the owner and the expiry', async () => {
    const calls: { address: string; functionName: string }[] = [];
    const chain = (owner: string, expired: unknown) => async (c: { address: string; functionName: string }) => { calls.push(c); return c.functionName === 'owner' ? owner : expired; };
    const who = { estate: 'faithnet', chainId: 34348, member: hex('a') };
    expect(await nameOwnedNow(chain(hex('A'), false) as never, who, 'ruth-2.me')).toBe(true);
    expect(calls.map((c) => [c.address, c.functionName])).toEqual([['0x9BE6c96F198a7EDaE0Bb80c98A68EB76Cb85a4bC', 'owner'], ['0x9BE6c96F198a7EDaE0Bb80c98A68EB76Cb85a4bC', 'isExpired']]);
    expect(await nameOwnedNow(chain(hex('b'), false) as never, who, 'ruth-2.me')).toBe(false);
    expect(await nameOwnedNow(chain(hex('a'), true) as never, who, 'ruth-2.me')).toBe(false);
    expect(await nameOwnedNow(chain(hex('a'), undefined) as never, who, 'ruth-2.me')).toBe(false);
    calls.length = 0;
    expect(await nameOwnedNow(chain(hex('a'), false) as never, { ...who, chainId: 3432073 }, 'ruth-2.me')).toBe(false);
    expect(await nameOwnedNow(chain(hex('a'), false) as never, who, 'ruth-2.org')).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('the email row', () => {
  const homeOrigin = 'https://home.example';
  const input = { homeOrigin, issuerDid: 'did:web:home.example:a:' + hex('1'), estateName: 'Hope', chainId: 22, member: hex('2'),
    id: 'ec1b52fd-a4ab-46d3-b205-95fc4ec8a708', from: 1_800_000_000,
    credentialStatus: bitstringStatusEntries({ index: 7, revocationList: homeOrigin + '/status/k/revocation/0', suspensionList: homeOrigin + '/status/k/suspension/0' }) };
  it('is Email Verified as the estate observed it: its own type, label, rule, record and a 30 day lifetime', () => {
    expect(email).toMatchObject({ key: 'email', typeId: 'urn:ap:EstateEmailVerified', vcTypes: ['urn:ap:EstateEmailVerified'],
      signedType: 'urn:ap:EstateEmailVerified', achievementType: null, ruleId: 'mailbox-challenge-v1', evidenceKind: 'mailbox-challenge',
      assurance: 'estate-observed-mailbox', holderRecord: 'credential.estate-email:home', holderRecordType: 'ap.home-estate-email.v1',
      holderFlag: 'estateEmail', lifetimeSeconds: 2_592_000, facetCredentialTypes: ['urn:ap:EstateEmailVerified'] });
  });
  it('has a valid definition and policy under the estate’s own label, never the independent station’s', () => {
    const { definition, policy, pins, schema } = email.profile(homeOrigin);
    expect(isCredentialTypeDefinitionV1(definition)).toBe(true);
    expect(credentialProfileDigests(definition, policy)).toEqual(pins);
    expect(definition.id).toBe('urn:ap:EstateEmailVerified');
    expect(definition.openBadge).toBeUndefined();
    expect(policy).toMatchObject({ assurance: 'estate-observed-mailbox', requiredEvidence: ['mailbox-challenge'], maxEvidenceAgeSeconds: 300, maxLifetimeSeconds: 2_592_000 });
    expect(policy.assurance).not.toBe('independent-mailbox-control');
    expect(schema).toMatchObject({ properties: { mailboxVerified: { const: true } }, required: ['mailboxVerified'], additionalProperties: false });
    expect(email.profile('https://other.example').pins).not.toEqual(pins);
    const facts = (assurance: string, kind: string) => checkIssuanceProfile(definition, policy, pins, { typeId: email.typeId, issuerKind: 'service', subjectKind: 'person',
      assurance, evidence: [{ kind, observedAt: 999 }], suite: 'vc+jwt', statusMethod: 'BitstringStatusListEntry', issuedAt: 1_000, expiresAt: 1_000 + 86_400 });
    expect(facts('estate-observed-mailbox', 'mailbox-challenge')).toEqual({ decision: 'match' });
    expect(facts('independent-mailbox-control', 'mailbox-challenge').decision).toBe('deny');
    expect(facts('estate-observed-mailbox', 'custody-session').decision).toBe('deny');
  });
  it('builds the federation station’s document shape, and its subject says only that a mailbox was verified', () => {
    const vc = email.build(input);
    expect(Object.keys(vc)).toEqual(['@context', 'id', 'type', 'issuer', 'holder', 'validFrom', 'validUntil', 'credentialSubject', 'credentialProfile', 'credentialStatus']);
    expect(vc.type).toEqual(['VerifiableCredential', 'urn:ap:EstateEmailVerified']);
    expect(vc.issuer).toBe(input.issuerDid);
    expect(vc.holder).toBe('eip155:22:' + hex('2'));
    expect(vc.credentialSubject).toEqual({ mailboxVerified: true });
    expect(email.subject(input)).toEqual({ mailboxVerified: true });
    // No address, no commitment to one, nothing a mailbox could be found from.
    const { '@context': _terms, ...claims } = vc;
    expect(JSON.stringify(claims)).not.toMatch(/@|addressCommitment|commitment|mailto/i);
    expect(vc.credentialProfile).toEqual(email.profile(homeOrigin).pins);
    expect(Date.parse(vc.validUntil as string) - Date.parse(vc.validFrom as string)).toBe(2_592_000_000);
    expect(email.interval(vc)).toEqual({ from: input.from, until: input.from + 2_592_000 });
    expect(() => email.build({ ...input, issuerDid: 'did:web:elsewhere.example:a:' + hex('1') })).toThrow();
    expect(() => email.build({ ...input, id: 'nope' })).toThrow();
  });
  it('recognises exactly its own credential for this person from this issuer', () => {
    const vc = email.build(input);
    const expected = { homeOrigin, issuerDid: input.issuerDid, chainId: 22, member: hex('2') };
    expect(email.matches(vc, expected)).toBe(true);
    expect(email.matches(vc, { ...expected, member: hex('3') })).toBe(false);
    expect(email.matches(vc, { ...expected, issuerDid: 'did:web:home.example:a:' + hex('9') })).toBe(false);
    expect(email.matches({ ...vc, credentialSubject: { mailboxVerified: true, email: 'x' } }, expected)).toBe(false);
    expect(email.matches({ ...vc, validUntil: new Date((input.from + 86_401) * 1000).toISOString() }, expected)).toBe(false);
    // A row never recognises the other row's credential.
    expect(member.matches(vc, expected)).toBe(false);
    expect(email.matches(member.build(input), expected)).toBe(false);
  });
});

describe('the rows’ evidence checks', () => {
  const order = (evidence: unknown, over: Partial<EstateEvidenceOrder> = {}): EstateEvidenceOrder =>
    ({ estate: 'hope', chainId: 22, member: hex('2'), operation: hex('a', 64), observedAt: 1_000, evidence, ...over });
  const receipt = 'aGVhZGVy.cGF5bG9hZA.c2ln';
  const ledger = (): MailboxReceiptLedger & { held: Map<string, string> } => {
    const held = new Map<string, string>();
    return { held, claim: async (jti, operation) => { if (!held.has(jti)) held.set(jti, operation); return held.get(jti) === operation; } };
  };
  const seen = { ok: true as const, addressCommitment: 'c'.repeat(43), jti: 'j'.repeat(22), checkedAt: 990 };
  const ports = (over: Partial<NonNullable<EstateEvidencePorts['mailbox']>> = {}, now = 1_010): EstateEvidencePorts => ({ now: () => now,
    mailbox: { origin: 'https://home.example', audience: 'hope-issuer', verifyMailboxReceipt: vi.fn(async () => seen), receipts: ledger(), ...over } });

  it('member: the layer’s own custody read decides, and a layer with no reader refuses', async () => {
    const custody = { kind: 'eoa' as const, address: hex('7') };
    const evidence = { kind: 'custody-session', custody };
    const custodies = vi.fn(async () => true);
    expect(await member.evidence(order(evidence), { now: () => 1_010, custodies })).toBe(true);
    expect(custodies).toHaveBeenCalledWith(hex('2'), custody);
    expect(await member.evidence(order(evidence), { now: () => 1_010, custodies: async () => false })).toEqual({ refused: 'custody_not_current' });
    expect(await member.evidence(order(evidence), { now: () => 1_010 })).toEqual({ refused: 'custody_reader_absent' });
    expect(await member.evidence(order(evidence), { now: () => 1_010, custodies: async () => { throw Error('rpc'); } })).toEqual({ refused: 'custody_check_failed' });
    for (const bad of [null, {}, { kind: 'mailbox-challenge', receipt }, { kind: 'custody-session', custody: { kind: 'eoa', address: '0x1' } }])
      expect(await member.evidence(order(bad), { now: () => 1_010, custodies })).toEqual({ refused: 'custody_evidence_missing' });
  });
  it('email: a fresh receipt for this agent is accepted, verified against this layer’s pins', async () => {
    const p = ports();
    expect(await email.evidence(order({ kind: 'mailbox-challenge', receipt }), p)).toBe(true);
    expect(p.mailbox!.verifyMailboxReceipt).toHaveBeenCalledWith(receipt, { estate: 'hope', origin: 'https://home.example', audience: 'hope-issuer', agent: 'eip155:22:' + hex('2'), now: 1_010 });
    // The same issuance is checked more than once by a layer; the same operation may spend the receipt again.
    expect(await email.evidence(order({ kind: 'mailbox-challenge', receipt }), p)).toBe(true);
  });
  it('email: no receipt is refused, and so is the member row’s evidence in its place', async () => {
    for (const bad of [undefined, null, {}, { kind: 'mailbox-challenge' }, { kind: 'mailbox-challenge', receipt: 'not a jws' },
      { kind: 'mailbox-challenge', receipt: 'a.b.' + 'c'.repeat(3000) }, { kind: 'custody-session', custody: { kind: 'eoa', address: hex('7') } }]) {
      const p = ports();
      expect(await email.evidence(order(bad), p)).toEqual({ refused: 'mailbox_receipt_missing' });
      expect(p.mailbox!.verifyMailboxReceipt).not.toHaveBeenCalled();
    }
  });
  it('email: an expired receipt is refused, by the verifier and by this check’s own clock', async () => {
    const e = { kind: 'mailbox-challenge', receipt };
    expect(await email.evidence(order(e), ports({ verifyMailboxReceipt: async () => ({ ok: false, reason: 'expired' }) }))).toEqual({ refused: 'mailbox_receipt_expired' });
    // Checked 300 seconds before now: over, whatever the verifier said.
    expect(await email.evidence(order(e), ports({}, 990 + 300))).toEqual({ refused: 'mailbox_receipt_expired' });
    // The issuer's first observation must fall inside the receipt's five minutes too.
    expect(await email.evidence(order(e, { observedAt: 990 + 300 }), ports())).toEqual({ refused: 'mailbox_receipt_expired' });
    expect(await email.evidence(order(e, { observedAt: 900 }), ports())).toEqual({ refused: 'mailbox_receipt_expired' });
  });
  it('email: a receipt for another agent is refused', async () => {
    const verify = vi.fn(async (_jws: string, expected: { agent: string }) => expected.agent === 'eip155:22:' + hex('3') ? seen : { ok: false as const, reason: 'agent' });
    expect(await email.evidence(order({ kind: 'mailbox-challenge', receipt }), ports({ verifyMailboxReceipt: verify }))).toEqual({ refused: 'mailbox_receipt_agent' });
    expect(await email.evidence(order({ kind: 'mailbox-challenge', receipt }, { member: hex('3') }), ports({ verifyMailboxReceipt: verify }))).toBe(true);
  });
  it('email: a receipt already spent for another issuance is refused', async () => {
    const receipts = ledger();
    const e = { kind: 'mailbox-challenge', receipt };
    expect(await email.evidence(order(e), ports({ receipts }))).toBe(true);
    expect(await email.evidence(order(e, { operation: hex('b', 64) }), ports({ receipts }))).toEqual({ refused: 'mailbox_receipt_reused' });
    expect(receipts.held.get(seen.jti)).toBe(hex('a', 64));
  });
  it('email: a layer with no verifier, no ledger or no mailbox pins refuses; a throwing port is a refusal', async () => {
    const e = order({ kind: 'mailbox-challenge', receipt });
    expect(await email.evidence(e, { now: () => 1_010 })).toEqual({ refused: 'mailbox_verifier_absent' });
    expect(await email.evidence(e, ports({ verifyMailboxReceipt: undefined }))).toEqual({ refused: 'mailbox_verifier_absent' });
    expect(await email.evidence(e, ports({ receipts: undefined }))).toEqual({ refused: 'mailbox_ledger_absent' });
    expect(await email.evidence(e, ports({ verifyMailboxReceipt: async () => { throw Error('down'); } }))).toEqual({ refused: 'mailbox_check_failed' });
    expect(await email.evidence(e, ports({ verifyMailboxReceipt: async () => ({ ...seen, jti: '' }) }))).toEqual({ refused: 'mailbox_receipt_malformed' });
  });
});
