// Spec 470. Holder decisions are fresh vault reads. Operational state survives restart.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { accountDigest, newAccountAnchorSalt as digest } from '@agenticprimitives/verifiable-credentials/account';
import { sqliteVault, vaultTools } from '../../vault/test/support/sqlite-vault.js';
import {
  organizationMemberConsentService, withdrawMembershipConsent, type MembershipConsentPorts,
} from '../src/organization-member-consent.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { testMembershipSql } from './organization-member-sql.js';

const start = 1800000000, chainId = 31337;
const org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), stranger = '0x' + '3'.repeat(40);
const profile = 'ap-account-v1' as const;
const scope = membershipScope(chainId, org, member, profile);
const scopeDigest = accountDigest(scope);
const destination = () => 'credential.received:organization:ap-account-v1:' + digest();
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length > 0) cleanup.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'holder-consent-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const sql = testMembershipSql(() => new DatabaseSync(join(dir, 'index.db')), true);
  const pins = { org, chainId, profile, agreementDigest: digest(), definitionDigest: digest(), policyDigest: digest(),
    termsContext: 'urn:membership:test', maxHeadAgeSeconds: 60, maxAnchorDelaySeconds: 90 };
  const pilot = { ...pins, type: 'ap.organization-member-pilot.v1', validFrom: start, validUntil: start + 7200, participants: [scopeDigest] };
  const requestDigest = digest();
  const consent = { ...pins, member, requestDigest, revision: 1, status: 'active' as 'active' | 'withdrawn',
    validFrom: start, validUntil: start + 3600 };
  const situation = { status: 'active' as const, membershipEpoch: 1, membershipUntil: start + 3600,
    admittedAt: new Date((start - 15) * 1000).toISOString(), admissionDigest: digest(), acceptanceDigest: digest() };
  const choice = { owner: member, scopeDigest, situationDigest: accountDigest(situation), consent };
  const observation = { scopeDigest, observedAt: start, freshUntil: start + 60, situation };
  const claim = { member, chainId, requestDigest, consentRevision: 1, deadline: start + 60, key: destination(), recordDigest: digest() };
  const evidence = { readAccountSignature: vi.fn(), issuerTrust: vi.fn(), standing: vi.fn(), issuanceAnchor: vi.fn(), status: vi.fn() };
  const p: MembershipConsentPorts = {
    sql, now: () => start, pilot, evidence, readAuthorization: async () => choice, readSituation: async () => observation,
  };
  const reopen = () => organizationMemberConsentService(p);
  const service = reopen();
  const prepare = () => service.prepare(scope, pilot.agreementDigest);
  const open = async () => expect(await prepare()).toEqual({ requestDigest });
  return { sql, service, p, pilot, choice, claim, evidence, prepare, open, reopen, observation, requestDigest };
}

it('uses the same authenticated vault decision on every retry, even on a cold start', async () => {
  const f = fixture();
  const { vault, sqlite } = sqliteVault();
  cleanup.push(() => sqlite.close());
  // The stand-in authenticates the owner outside vaultTools, just like the encrypted pilot adapter.
  const tools = vaultTools(vault, member);
  // A fixture-only locator. The production binding provides the owner's protected decision directly.
  const recordType = 'credential.request:organization:' + profile + ':' + member;
  const save = async () => expect((await tools('set_vault_record', { recordType, data: f.choice })).body.ok).toBe(true);
  let grant = true;
  f.p.readAuthorization = async id => {
    if (!grant || id !== scopeDigest) return null;
    const read = await tools('get_vault_record', { recordType });
    return read.body.ok === true ? read.body.data as typeof f.choice : null;
  };
  expect(await f.prepare()).toBeNull();
  await save();
  expect(await f.service.consent(f.requestDigest)).toBeNull();
  expect(await f.service.claimDeposit(f.claim)).toBe(false);
  await f.open();
  expect(await f.reopen().prepare(scope, f.pilot.agreementDigest)).toEqual({ requestDigest: f.requestDigest });
  expect(await f.service.consentForSituation(f.requestDigest, f.choice.situationDigest)).toEqual(f.choice.consent);
  expect(await f.service.consentForSituation(f.requestDigest, digest())).toBeNull();
  expect(await f.service.consentForSituation(f.requestDigest, undefined as never)).toBeNull();
  grant = false;
  expect(await f.reopen().consent(f.requestDigest)).toBeNull();
  expect(await f.service.claimDeposit(f.claim)).toBe(false);
  grant = true;
  expect(await f.service.claimDeposit(f.claim)).toBe(true);
  f.choice.consent.revision++;
  f.choice.consent.status = 'withdrawn';
  await save();
  expect(await f.reopen().claimDeposit(f.claim)).toBe(false);
  expect(await f.prepare()).toBeNull();
});

it('binds exactly one immutable destination and payload across conflicting deposits and a lost response', async () => {
  const f = fixture();
  await f.open();
  const attempts = [f.claim, { ...f.claim, key: destination() }, { ...f.claim, recordDigest: digest() }];
  const results = await Promise.all(attempts.map(v => f.reopen().claimDeposit(v)));
  expect(results.filter(Boolean)).toHaveLength(1);
  for (const [i, claim] of attempts.entries()) {
    expect(await f.reopen().claimDeposit({ ...claim, deadline: start + 45 })).toBe(results[i]);
  }
  const ledger = JSON.stringify(['holder_consent_heads', 'holder_consent_requests'].map(table => f.sql.exec('SELECT * FROM ' + table)));
  for (const raw of [member, org, f.claim.key, f.claim.recordDigest, f.requestDigest, f.choice.situationDigest,
    f.observation.situation.admissionDigest, f.observation.situation.acceptanceDigest]) expect(ledger).not.toContain(raw);
});

it('persists a withdrawal and a conflict at the same revision across restarts and rollback', async () => {
  for (const changed of [{ status: 'withdrawn', revision: 2 }, { validUntil: start + 90 }]) {
    const f = fixture();
    await f.open();
    const original = { ...f.choice.consent };
    Object.assign(f.choice.consent, changed);
    expect(await f.service.consent(f.requestDigest)).toBeNull();
    Object.assign(f.choice.consent, original);
    expect(await f.reopen().claimDeposit(f.claim)).toBe(false);
    expect(await f.prepare()).toBeNull();
  }
});

it('blocks an in-flight stale read when a withdrawal reaches the same writer first', async () => {
  const f = fixture();
  await f.open();
  let reads = 0;
  f.p.readAuthorization = async () => {
    if (++reads === 2) withdrawMembershipConsent(f.sql, scopeDigest, f.choice.consent.revision + 1);
    return f.choice;
  };
  expect(await f.reopen().claimDeposit(f.claim)).toBe(false);
  expect(reads).toBe(2);
  expect(await f.service.consent(f.requestDigest)).toBeNull();
});

it('keeps a new decision from taking over a prior request, epoch or destination', async () => {
  const f = fixture();
  await f.open();
  expect(await f.service.claimDeposit(f.claim)).toBe(true);
  f.choice.consent.revision++;
  expect(await f.prepare()).toBeNull();
  f.choice.consent.requestDigest = digest();
  f.choice.consent.revision++;
  expect(await f.prepare()).toBeNull();
  f.observation.situation.membershipEpoch++;
  f.choice.situationDigest = accountDigest(f.observation.situation);
  const requestDigest = digest();
  Object.assign(f.choice.consent, { requestDigest, revision: 4 });
  expect(await f.prepare()).toEqual({ requestDigest });
  expect(await f.service.claimDeposit(f.claim)).toBe(false);
  expect(await f.service.claimDeposit({ ...f.claim, requestDigest, consentRevision: 4 })).toBe(false);
  expect(await f.service.claimDeposit({ ...f.claim, requestDigest, consentRevision: 4, key: destination(), recordDigest: digest() })).toBe(true);
});

it('stops unknown requests and unapproved participants before reading any private evidence', async () => {
  const f = fixture();
  const auth = vi.spyOn(f.p, 'readAuthorization');
  const fact = vi.spyOn(f.p, 'readSituation');
  const variants = [membershipScope(chainId, org, stranger, profile), membershipScope(chainId, org, member, 'ap-sa-v1'),
    membershipScope(chainId + 1, org, member, profile), { ...scope, issuer: scope.subject }];
  for (const s of variants) expect(await f.service.prepare(s, f.pilot.agreementDigest)).toBeNull();
  expect(await f.service.prepare(scope, digest())).toBeNull();
  expect(await f.service.consent(digest())).toBeNull();
  expect(auth).not.toHaveBeenCalled();
  expect(fact).not.toHaveBeenCalled();
});

it.each(['owner', 'scope', 'policy', 'chain', 'limits', 'situation', 'stale', 'aged', 'reused decisions',
  'unread', 'expired', 'withdrawn during observation', 'slow read', 'clock reversal'])('refuses %s', async cause => {
  const f = fixture();
  const { choice: a, observation: o } = f;
  switch (cause) {
    case 'owner': a.owner = stranger; break;
    case 'scope': a.scopeDigest = digest(); break;
    case 'policy': a.consent.policyDigest = digest(); break;
    case 'chain': a.consent.chainId++; break;
    case 'limits': a.consent.maxHeadAgeSeconds++; break;
    case 'situation': o.situation.membershipEpoch++; break;
    case 'stale': o.freshUntil = start; break;
    case 'aged': o.freshUntil++; break;
    case 'reused decisions':
      o.situation.acceptanceDigest = o.situation.admissionDigest;
      a.situationDigest = accountDigest(o.situation);
      break;
    case 'unread': f.p.readAuthorization = async () => { throw Error('vault unavailable'); }; break;
    case 'expired': a.consent.validUntil = start; break;
    case 'withdrawn during observation': f.p.readSituation = async () => { a.consent.status = 'withdrawn'; return o; }; break;
    case 'slow read': f.p.readSituation = async () => { f.p.now = () => start + 60; return o; }; break;
    case 'clock reversal': f.p.readSituation = async () => { f.p.now = () => start - 1; return o; }; break;
  }
  expect(await f.prepare()).toBeNull();
  expect(f.sql.exec('SELECT * FROM holder_consent_requests')).toHaveLength(0);
});

it('refuses malformed deposits and absent evidence without acquiring a lock on a destination', async () => {
  const f = fixture();
  await f.open();
  for (const change of [{ member: stranger }, { chainId: chainId + 1 }, { requestDigest: digest() }, { key: 'credential.received:x' },
    { consentRevision: 0 }, { deadline: start }, { deadline: start + 61 }, { recordDigest: '' }, { extra: 'unbound' }]) {
    expect(await f.service.claimDeposit({ ...f.claim, ...change })).toBe(false);
  }
  const source = f.p.readSituation;
  f.p.readSituation = async () => null;
  expect(await f.service.claimDeposit(f.claim)).toBe(false);
  f.p.readSituation = source;
  expect(await f.service.claimDeposit(f.claim)).toBe(true);
  const malformed = { ...f.p, evidence: { ...f.evidence, issuerTrust: undefined } };
  expect(() => organizationMemberConsentService(malformed as never)).toThrow('membership_holder_unconfigured');
});

it('refuses a deadline that outlives the latest membership observation', async () => {
  const f = fixture();
  await f.open();
  f.observation.freshUntil = start + 10;
  expect(await f.service.claimDeposit(f.claim)).toBe(false);
  expect(await f.service.claimDeposit({ ...f.claim, deadline: f.observation.freshUntil })).toBe(true);
});

it('requires all independent evidence readers and keeps malformed pilot text out of errors', () => {
  const f = fixture();
  expect(() => organizationMemberConsentService({ ...f.p, pilot: 'private-invalid-setting' }))
    .toThrow(/^membership_holder_unconfigured$/);
  const service = organizationMemberConsentService({ ...f.p, pilot: JSON.stringify(f.pilot) });
  void service.standing('opening');
  expect(f.evidence.standing).toHaveBeenCalledWith('opening');
});
