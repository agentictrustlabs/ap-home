import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { serializeErc6492Signature, type Hex } from 'viem';
import { boundMembershipAgreement } from '@ap-home/shared/membership-exchange';
import type { MembershipBoundHolderReader } from '../src/organization-member-bound.js';
import {
  accountDigest, encodeAccountObject, newAccountAnchorSalt as digest, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import {
  createOrganizationMemberAuthority, parseMembershipOrder, type MembershipOrder, type OrganizationMemberAuthorityPorts,
} from '../src/organization-member-authority.js';
import { membershipRecord, membershipRecordKey } from '../src/org-membership-record.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { organizationRequestKey } from '../src/organization-member-request.js';
import { testMembershipSql } from './organization-member-sql.js';

const org = '0x' + 'a'.repeat(40), member = '0x' + 'b'.repeat(40), steward = '0x' + 'c'.repeat(40);
const start = 1800000000, chainId = 31337, profile = 'ap-account-v1' as const;
const identity = membershipScope(chainId, org, member, profile);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); });

async function fixture(cold = false, delivery: { issuer?: boolean; holder?: boolean } = {}, bound = false) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-authority-'));
  const open = () => new DatabaseSync(join(dir, 'ledger.sqlite'));
  const db = open();
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const ledger = cold ? testMembershipSql(open, true) : testMembershipSql(() => db);
  const now = { t: start };
  const requestDigest = digest(), mandateDigest = digest();
  const pins = { agreementDigest: digest(), definitionDigest: digest(), policyDigest: digest() };
  const holderPins = { profile: 'ap-bound-holder-v1', baseAgreementDigest: pins.agreementDigest, policyDigest: digest() };
  if (bound) pins.agreementDigest = boundMembershipAgreement(holderPins);
  const settings = { org, chainId, profile, ...pins, termsContext: 'urn:test:membership',
    maxHeadAgeSeconds: 20, maxAnchorDelaySeconds: 40, validFrom: start - 100, validUntil: start + 1800 };
  const pilot = { ...settings, ...(bound && { boundHolder: holderPins }), participants: [accountDigest(identity)], type: 'ap.organization-member-pilot.v1' };
  const scope = { ...identity, steward, mandateDigest, requestDigest, admittedAt: new Date((start - 80) * 1000).toISOString() };
  const { issuer, subject, organization, admittedAt } = scope;
  const scopeDigest = accountDigest(scope);
  const mandate = { scopeDigest, mandateDigest, organization, steward, capability: 'credential.issue' as const };
  const note = membershipRecord({ org, member, now: () => admittedAt });
  const request = { type: 'ap.organization-member-request.v1', org, member, accountProfile: profile, requestDigest };
  const situation = { admittedAt, membershipEpoch: 1, membershipUntil: start + 2000, status: 'active' as const,
    admissionDigest: digest(), acceptanceDigest: digest() };
  const challenge = { issuer, subject, agreementDigest: pins.agreementDigest, definitionDigest: pins.definitionDigest,
    nonce: digest(), created: start, expires: start + 60 };
  const proof = await secureAccountBody('ApSubjectControlV1', challenge, pins.agreementDigest,
    { did: subject, custodyEpoch: 0, signTypedData: async () => '0x' + 'ab'.repeat(65) as `0x${string}` });
  const wrap = (data: Hex) => serializeErc6492Signature({
    address: ('0x' + 'd'.repeat(40)) as Hex, data, signature: proof.proof.proofValue,
  });
  const control = { challenge, statement: encodeAccountObject(proof), ...(bound && { wrapper: wrap('0x11223344') }) };
  const accepted = { kind: 'verified', custodyEpoch: 0, deployed: false, path: 'simulated-6492',
    block: { hash: digest(), number: 23n, timestamp: start } } as const;
  const readBound = vi.fn<MembershipBoundHolderReader['readBoundHolderSignature']>(async () => accepted);
  const choice = { delivery: 'after-publication' as const };
  const approval = { ...situation, ...pins, scopeDigest, controlDigest: accountDigest(proof), ...(delivery.issuer && choice),
    validFrom: start - 5, validUntil: start + 300, credentialValidFrom: start, credentialValidUntil: start + 600 };
  const consent = { ...settings, ...(delivery.holder && choice), member, requestDigest, revision: 1, status: 'active' as const };
  const interval = () => ({ observedAt: now.t, freshUntil: now.t + 60 });
  const consentRead = vi.fn(async (id: string, decision: string) =>
    id === requestDigest && decision === accountDigest(situation) ? consent : null);
  const p: OrganizationMemberAuthorityPorts = {
    pilot: JSON.stringify(pilot), now: () => now.t, ledger,
    ...(bound && { boundHolder: { policyDigest: holderPins.policyDigest, readBoundHolderSignature: readBound },
      confirmControl: async (id: string, request: string, decision: string, approved: string) =>
        id === accountDigest(identity) && request === requestDigest && decision === accountDigest(consent) &&
        approved === accountDigest(challenge) }),
    async readRecord(owner, key) {
      if (owner !== org) return null;
      if (key === membershipRecordKey(member)) return note;
      return key === organizationRequestKey(profile, member) ? request : null;
    },
    readApproval: async () => approval,
    readMandate: async () => ({ ...mandate, ...interval() }),
    readSituation: async () => ({ organization, subject, situation, ...interval() }),
    consent: consentRead,
    readControl: async () => control,
    readAccountSignature: async () => ({ kind: 'smart-agent', signatureValid: true, custodyEpoch: 0,
      block: { hash: digest(), number: 23n, timestamp: now.t } }),
    publication: async () => ({ state: 'reserved' }),
  };
  const build = () => createOrganizationMemberAuthority(p);
  const order = (overrides: Partial<MembershipOrder> = {}): MembershipOrder => {
    const { status, admittedAt: _ts, validFrom, validUntil, delivery: _choice, ...claims } = approval;
    const evidence = { ...claims, approvalDigest: accountDigest(approval), consentDigest: accountDigest(consent), ...overrides };
    const reservation = accountDigest({ organization, member, membershipEpoch: evidence.membershipEpoch, profile, type: identity.credentialType });
    return { ...scope, ...evidence, ...interval(), reservation, bindingDigest: accountDigest({ reservation, evidence }) };
  };
  const rows = () => ledger.exec('SELECT * FROM membership_reservations');
  return { p, build, now, scope, note, request, approval, consent, consentRead, control, mandate, situation, order, rows,
    nonce: challenge.nonce, scopeDigest, readBound, accepted, wrap, ...build() };
}

it('requires the negotiated reader and the same envelope at the irreversible reservation boundary', async () => {
  const direct = await fixture(), f = await fixture(false, {}, true);
  const bound = f.p.boundHolder!;
  direct.p.readControl = async () => ({ ...direct.control, wrapper: f.control.wrapper });
  expect(await direct.authority.reserve(direct.order(), direct.nonce)).toBe('refused');
  const reserve = () => f.authority.reserve(f.order(), f.nonce);
  const conventional = vi.fn(f.p.readAccountSignature);
  f.p.readAccountSignature = conventional;
  f.p.boundHolder = undefined;
  expect(() => f.build()).toThrow('membership_authority_unconfigured');
  f.p.boundHolder = { ...bound, policyDigest: digest() };
  expect(await reserve()).toBe('refused');
  f.p.boundHolder = bound;
  f.p.readControl = async () => ({ ...f.control, wrapper: undefined });
  expect(await reserve()).toBe('refused');
  f.p.readControl = async () => ({ ...f.control,
    statement: f.control.statement + ' ' });
  expect(await reserve()).toBe('refused');
  expect(f.readBound).not.toHaveBeenCalled();
  f.p.readControl = async () => f.control;
  const { accepted, accepted: { block } } = f;
  for (const override of [
    { kind: 'unread' }, { kind: 'refused' }, { custodyEpoch: 1 }, { deployed: true }, { path: 'unwrapped-1271' },
    { extra: 'unrecognized' }, { block: { ...block, hash: 'bad' } }, { block: { ...block, timestamp: start - 21 } },
    { block: { ...block, timestamp: start + 1 } },
  ]) {
    f.readBound.mockResolvedValueOnce({ ...accepted, ...override } as typeof accepted);
    expect(await reserve()).toBe('refused');
  }
  f.readBound.mockRejectedValueOnce(Error('offline'));
  expect(await reserve()).toBe('refused');
  let first = true;
  f.p.readControl = async () => {
    if (!first) return { ...f.control, wrapper: f.wrap('0x11223345') };
    first = false;
    return f.control;
  };
  expect(await reserve()).toBe('refused');
  expect(f.rows()).toHaveLength(0);
  f.p.readControl = async () => f.control;
  const confirmed = f.p.confirmControl;
  f.p.confirmControl = undefined;
  expect(() => f.build()).toThrow('membership_authority_unconfigured');
  let reads = 0;
  f.p.confirmControl = async () => ++reads === 1;
  expect(await reserve()).toBe('refused');
  expect(reads).toBe(2);
  expect(f.rows()).toHaveLength(0);
  f.p.confirmControl = confirmed;
  expect(await reserve()).toBe('reserved');
  expect(await reserve()).toBe('refused');
  expect(f.readBound).toHaveBeenCalledWith(expect.objectContaining({
    purpose: 'credential-subject', address: member, agreementDigest: f.control.challenge.agreementDigest,
  }));
  expect(await f.authority.readAccountSignature({
    chainId, address: member as Hex, digest: digest(), signature: ('0x' + 'ab'.repeat(65)) as Hex, at: 'head',
  })).toMatchObject({ kind: 'unread' });
  expect(conventional).not.toHaveBeenCalled();
  expect(JSON.stringify(f.rows())).not.toContain(f.control.wrapper!);
});

it('requires an independent issuer situation and consent for the very same decisions', async () => {
  const f = await fixture();
  expect(await f.authority.observe(f.scope)).toMatchObject({ situation: f.situation, approval: f.approval });
  expect(f.consentRead).toHaveBeenCalledWith(f.scope.requestDigest, accountDigest(f.situation));
  const original = f.order();
  expect(await f.authority.lookup(original)).toMatchObject({ state: 'absent' });
  expect(await f.authority.control(original)).toEqual(f.control);
  expect(await f.revalidate(original)).toBeNull();
  f.consent.revision++;
  expect(await f.authority.lookup(original)).toBeNull();
  expect(await f.authority.reserve(original, f.nonce)).toBe('refused');
  expect(f.rows()).toEqual([]);
});

it('rejects a start before the steward release without consuming the nonce or reserving the epoch', async () => {
  const f = await fixture();
  f.approval.credentialValidFrom = f.approval.validFrom - 1;
  expect(await f.authority.observe(f.scope)).toBeNull();
  expect(await f.authority.reserve(f.order(), f.nonce)).toBe('refused');
  expect(f.rows()).toEqual([]);
  f.approval.credentialValidFrom = f.approval.validFrom;
  expect(await f.authority.observe(f.scope)).toMatchObject({ approval: f.approval });
});

it.each(['expired roster', 'wrong request', 'wrong decision', 'missing approval', 'mandate substitution',
  'same decision twice', 'late admission', 'stale mandate', 'future situation', 'withdrawn consent', 'expired agreement'])(
  'withholds observation, reservation and delivery after %s', async reason => {
    const f = await fixture();
    const order = f.order();
    if (reason === 'expired roster') f.note.endedAt = f.scope.admittedAt;
    if (reason === 'wrong request') f.request.member = steward;
    if (reason === 'wrong decision') f.situation.admissionDigest = digest();
    if (reason === 'missing approval') f.p.readApproval = async () => null;
    if (reason === 'mandate substitution') f.mandate.steward = member;
    if (reason === 'same decision twice') f.situation.admissionDigest = f.approval.admissionDigest = f.situation.acceptanceDigest;
    if (reason === 'late admission') f.approval.credentialValidFrom = start - 100;
    if (reason === 'stale mandate') f.p.readMandate = async () => ({ ...f.mandate, observedAt: start - 59, freshUntil: start });
    if (reason === 'future situation') f.p.readSituation = async () =>
      ({ organization: identity.organization, subject: identity.subject, situation: f.situation, observedAt: start + 1, freshUntil: start + 61 });
    if (reason === 'withdrawn consent') f.p.consent = async () => null;
    if (reason === 'expired agreement') f.now.t += 1800;
    expect(await f.authority.observe(f.scope)).toBeNull();
    expect(await f.authority.lookup(order)).toBeNull();
    expect(await f.authority.reserve(order, f.nonce)).toBe('refused');
    expect(f.rows()).toEqual([]);
  });

it('checks the pinned cohort before evidence reads and enforces exact mechanical and signed bindings separately', async () => {
  const f = await fixture();
  const readSituation = vi.spyOn(f.p, 'readSituation');
  expect(await f.authority.observe({ ...f.scope, subject: membershipScope(chainId, org, steward, profile).subject })).toBeNull();
  expect(readSituation).not.toHaveBeenCalled();
  for (const patch of [{ credentialType: 'EstateMember' }, { organization: 'elsewhere' }, { profile: 'ap-sa-v1' },
    { subject: identity.issuer }, { steward: org }, { unknown: false }, { mandateDigest: digest() }, { freshUntil: start + 61 },
    { observedAt: start + 1 }, { bindingDigest: digest() }, { reservation: digest() }, { credentialValidUntil: start }]) {
    expect(parseMembershipOrder({ ...f.order(), ...patch }, chainId, org, start)).toBeNull();
  }
  for (const override of [{ credentialValidUntil: start + 15 }, { acceptanceDigest: digest() }, { membershipEpoch: 2 },
    { policyDigest: digest() }, { controlDigest: digest() }]) {
    const unapproved = f.order(override);
    expect(parseMembershipOrder(unapproved, chainId, org, start)).toEqual(unapproved);
    expect(await f.authority.reserve(unapproved, f.nonce)).toBe('refused');
  }
  expect(f.rows()).toEqual([]);
});

it.each(['wrong nonce', 'wrong statement', 'bad proof', 'wrong challenge', 'future head', 'late reply',
  'revised consent', 'withdrawn control', 'withdrawal', 'stale head at commit'])('does not consume control on %s', async reason => {
  const f = await fixture();
  const read = f.p.readAccountSignature;
  const order = f.order();
  if (reason === 'wrong statement') f.control.statement += ' ';
  if (reason === 'wrong challenge') f.control.challenge.definitionDigest = digest();
  f.p.readAccountSignature = async query => {
    if (reason === 'bad proof') return { kind: 'unread', reason: 'missing' };
    const answer = await read(query);
    if (reason === 'future head' && answer.kind === 'smart-agent') answer.block.timestamp++;
    if (reason === 'late reply') f.now.t += 60;
    if (reason === 'revised consent') f.consent.revision++;
    if (reason === 'withdrawn control') f.p.readControl = async () => null;
    if (reason === 'withdrawal') f.withdraw(f.scopeDigest);
    if (reason === 'stale head at commit') {
      const previous = f.p.readSituation;
      f.p.readSituation = async scope => { f.now.t += 21; return previous(scope); };
    }
    return answer;
  };
  expect(await f.authority.reserve(order, reason === 'wrong nonce' ? digest() : f.nonce)).toBe('refused');
  expect(f.rows()).toEqual([]);
});

it('atomically consumes once, resumes across a restart, and prevents nonce replay in a later epoch', async () => {
  const f = await fixture(true);
  const order = f.order();
  const results = await Promise.all([f.authority.reserve(order, f.nonce), f.build().authority.reserve(order, f.nonce)]);
  expect(results.sort()).toEqual(['conflict', 'reserved']);
  expect(f.rows()).toHaveLength(1);
  const receipt = await f.build().revalidate(order);
  expect(receipt).toMatchObject({ reservation: order.reservation, bindingDigest: order.bindingDigest });
  for (const slot of Object.values(receipt!.slots)) expect(slot >= 0 && slot < 131072).toBe(true);
  for (const privateValue of [f.nonce, f.scope.steward, member, org, f.scope.requestDigest, f.control.statement])
    expect(JSON.stringify(f.rows())).not.toContain(privateValue);
  f.approval.membershipEpoch = ++f.situation.membershipEpoch;
  expect(await f.authority.reserve(f.order(), f.nonce)).toBe('conflict');
  expect(f.rows()).toHaveLength(1);
  expect(await f.revalidate(order)).toBeNull();
});

it('pins the original authorization across signed and published retries after the challenge expires', async () => {
  const f = await fixture(true);
  expect(await f.authority.reserve(f.order(), f.nonce)).toBe('reserved');
  const receipt = await f.revalidate(f.order());
  f.now.t += 70;
  f.p.readControl = async () => null;
  const retry = f.order();
  expect(await f.build().revalidate(retry)).toEqual({ ...receipt, freshUntil: retry.freshUntil });
  f.p.publication = async () => null;
  expect(await f.authority.lookup(retry)).toBeNull();
  f.p.publication = async () => ({ state: 'signed' });
  expect(await f.authority.lookup(retry)).toMatchObject({ state: 'signed' });
  f.p.publication = async () => ({ state: 'published', credential: 'private bytes', opening: 'private opening' });
  expect(await f.authority.lookup(retry)).toMatchObject({ state: 'published', credential: 'private bytes' });
  f.approval.validUntil--;
  expect(await f.authority.lookup(f.order())).toBeNull();
  expect(await f.revalidate(retry)).toBeNull();
});

it('persists withdrawal during a protected artifact read and stops all future releases', async () => {
  const f = await fixture(true);
  const order = f.order();
  expect(await f.authority.reserve(order, f.nonce)).toBe('reserved');
  f.p.publication = async () => {
    f.build().withdraw(f.scopeDigest);
    return { state: 'published', credential: 'private bytes', opening: 'private opening' };
  };
  expect(await f.authority.lookup(order)).toBeNull();
  const restarted = f.build();
  expect(await restarted.authority.observe(f.scope)).toBeNull();
  expect(await restarted.revalidate(order)).toBeNull();
  expect(f.rows()).toHaveLength(1);
});

it('refuses to sign or return an artifact when the persisted allocation no longer matches the nonce receipt', async () => {
  const f = await fixture(true);
  const order = f.order();
  expect(await f.authority.reserve(order, f.nonce)).toBe('reserved');
  f.p.ledger.exec('UPDATE membership_reservations SET suspension = (suspension + 1) % 131072');
  const service = f.build();
  expect(await service.revalidate(order)).toBeNull();
  expect(await service.authority.lookup(order)).toBeNull();
  expect(await service.authority.reserve(order, f.nonce)).toBe('refused');
});

const published = { state: 'published' as const, credential: 'private credential', opening: 'private opening' };
async function delayed(issuer = true, holder = true) {
  const f = await fixture(true, { issuer, holder });
  const original = f.order();
  const { reservation, bindingDigest, agreementDigest } = original;
  const ref = { reservation, bindingDigest, agreementDigest };
  expect(await f.authority.reserve(original, f.nonce)).toBe('reserved');
  const rows = f.rows();
  f.now.t += 70;
  const control = vi.fn(async () => null);
  const publication = vi.fn<OrganizationMemberAuthorityPorts['publication']>(async () => published);
  const deliveryOrder = vi.fn(async () => original);
  Object.assign(f.p, { publication, deliveryOrder, readControl: control });
  return { ...f, publication, deliveryOrder, control, ref, original, rowsBefore: rows };
}

it('renews only the read window for an opted-in published credential after restart', async () => {
  const f = await delayed();
  const { refreshDelivery } = f.build();
  expect(await f.revalidate(f.original)).toBeNull();
  expect(await refreshDelivery(f.ref)).toEqual({ order: f.order(), credential: published.credential, opening: published.opening });
  expect(f.deliveryOrder).toHaveBeenCalledWith(f.ref);
  expect(f.publication).toHaveBeenCalledWith(f.order());
  f.now.t = f.approval.validUntil - 1;
  const last = await refreshDelivery(f.ref);
  expect(last?.order).toEqual({ ...f.order(), freshUntil: f.approval.validUntil });
  expect(f.original.observedAt).toBe(start);
  expect(f.original.freshUntil).toBe(start + 60);
  expect(f.rows()).toEqual(f.rowsBefore);
  expect(f.control).not.toHaveBeenCalled();
});

it.each([[false, false], [false, true], [true, false]])(
  'preserves manual release without both delivery choices (issuer %s, holder %s)', async (issuer, holder) => {
    const f = await delayed(issuer, holder);
    expect(await f.refreshDelivery(f.ref)).toBeNull();
    expect(await f.currentDelivery(f.ref)).toBe(false);
    expect(f.publication).not.toHaveBeenCalled();
    expect(await f.authority.lookup(f.order())).toMatchObject(published);
    // Adding either choice later changes a digest bound by the original reservation.
    f.approval.delivery = f.consent.delivery = 'after-publication';
    expect(await f.refreshDelivery(f.ref)).toBeNull();
  });

it('checks the agreement and durable nonce receipt before opening the issuer order', async () => {
  const f = await delayed();
  for (const change of [{ reservation: digest() }, { bindingDigest: digest() }, { agreementDigest: digest() }, { extra: true }])
    expect(await f.refreshDelivery({ ...f.ref, ...change })).toBeNull();
  f.p.ledger.exec('UPDATE membership_reservations SET revocation = (revocation + 1) % 131072');
  expect(await f.refreshDelivery(f.ref)).toBeNull();
  expect(f.deliveryOrder).not.toHaveBeenCalled();
  expect(f.publication).not.toHaveBeenCalled();
});

it.each(['missing station', 'missing order', 'wrong binding', 'malformed observation', 'future observation',
  'revised consent', 'changed approval', 'withdrawal', 'approval expired', 'ended roster', 'changed request',
  'new membership epoch', 'revoked mandate', 'stale situation'])('withholds automatic release for %s', async reason => {
  const f = await delayed();
  if (reason === 'missing station') delete f.p.deliveryOrder;
  if (reason === 'missing order') f.p.deliveryOrder = async () => null;
  if (reason === 'wrong binding') f.p.deliveryOrder = async () => f.order({ controlDigest: digest() });
  if (reason === 'malformed observation') f.p.deliveryOrder = async () => ({ ...f.original, freshUntil: start + 61 });
  if (reason === 'future observation') f.p.deliveryOrder = async () =>
    ({ ...f.original, observedAt: f.now.t + 1, freshUntil: f.now.t + 61 });
  if (reason === 'revised consent') f.consent.revision++;
  if (reason === 'changed approval') f.approval.validUntil--;
  if (reason === 'withdrawal') f.withdraw(f.scopeDigest);
  if (reason === 'approval expired') f.now.t = f.approval.validUntil;
  if (reason === 'ended roster') f.note.endedAt = f.scope.admittedAt;
  if (reason === 'changed request') f.request.requestDigest = digest();
  if (reason === 'new membership epoch') f.approval.membershipEpoch = ++f.situation.membershipEpoch;
  if (reason === 'revoked mandate') f.p.readMandate = async () => null;
  if (reason === 'stale situation') f.p.readSituation = async () => ({ organization: identity.organization, subject: identity.subject, situation: f.situation,
    observedAt: start, freshUntil: start + 60 });
  expect(await f.refreshDelivery(f.ref)).toBeNull();
  expect(await f.currentDelivery(f.ref)).toBe(false);
  expect(f.publication).not.toHaveBeenCalled();
  expect(f.control).not.toHaveBeenCalled();
  expect(f.rows()).toEqual(f.rowsBefore);
});

it('requires fresh confirmed publication and fails closed on a withdrawal during the read', async () => {
  const f = await delayed();
  for (const result of [null, { state: 'reserved' as const }, { state: 'signed' as const }, { ...published, opening: '' }]) {
    f.publication.mockResolvedValueOnce(result);
    expect(await f.refreshDelivery(f.ref)).toBeNull();
  }
  f.publication.mockImplementationOnce(async () => { f.now.t += 60; return published; });
  expect(await f.refreshDelivery(f.ref)).toBeNull();
  f.publication.mockImplementationOnce(async () => { f.withdraw(f.scopeDigest); return published; });
  expect(await f.refreshDelivery(f.ref)).toBeNull();
  expect(await f.build().refreshDelivery(f.ref)).toBeNull();
});

it('propagates private dependency failures for a bounded retry', async () => {
  const f = await delayed();
  f.deliveryOrder.mockRejectedValueOnce(Error('vault unavailable'));
  await expect(f.refreshDelivery(f.ref)).rejects.toThrow('vault unavailable');
  f.publication.mockRejectedValueOnce(Error('history unavailable'));
  await expect(f.refreshDelivery(f.ref)).rejects.toThrow('history unavailable');
  expect(await f.refreshDelivery(f.ref)).toMatchObject({ order: f.order() });
  expect(f.rows()).toEqual(f.rowsBefore);
});

it('rechecks both decisions before each write without a second release of the credential and opening', async () => {
  const f = await delayed();
  expect(await f.refreshDelivery(f.ref)).toMatchObject({ order: f.order() });
  expect(await f.currentDelivery(f.ref)).toBe(true);
  f.consent.revision++;
  expect(await f.currentDelivery(f.ref)).toBe(false);
  expect(f.publication).toHaveBeenCalledTimes(1);
  expect(f.rows()).toEqual(f.rowsBefore);
});

it('rechecks a signed manual order for publication without reviving the signing window or permitting delivery', async () => {
  const f = await delayed(false, false);
  const service = f.build();
  expect(await service.revalidate(f.original)).toBeNull();
  expect(await service.currentPublication(f.original)).toBe(true);
  expect(await service.currentDelivery(f.ref)).toBe(false);
  expect(f.publication).not.toHaveBeenCalled();
  expect(f.control).not.toHaveBeenCalled();
  expect(f.rows()).toEqual(f.rowsBefore);
  expect(await service.currentPublication({ ...f.original, controlDigest: digest() })).toBe(false);
  expect(await service.currentPublication({ ...f.original, bindingDigest: digest() })).toBe(false);
  f.consent.revision++;
  expect(await service.currentPublication(f.original)).toBe(false);
  f.consent.revision--;
  f.p.readMandate = async () => { throw Error('unavailable'); };
  expect(await f.build().currentPublication(f.original)).toBe(false);
});

it('withholds the same signed order on withdrawal while publication is being checked', async () => {
  const f = await delayed();
  const read = f.p.readMandate;
  f.p.readMandate = async target => {
    const answer = await read(target);
    f.withdraw(f.scopeDigest);
    return answer;
  };
  expect(await f.build().currentPublication(f.original)).toBe(false);
});
