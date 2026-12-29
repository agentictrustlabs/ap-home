// Spec 470. Encrypted issuer vault and canonical account credential, with synthetic signing and finality.
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  accountAnchorCommitment, accountCredentialBody, accountDigest, decodeAccountObject, encodeAccountObject,
  newAccountAnchorSalt as digest, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { organizationMemberStation, type MembershipStationPorts } from '../src/organization-member-station.js';
import { organizationMemberStore } from '../src/organization-member-store.js';
import { sqliteVault } from './support/sqlite-vault.js';

const owner = '0x' + 'ab'.repeat(20), organization = 'eip155:31337:' + owner;
const member = '0x' + 'cd'.repeat(20), issuer = 'did:pkh:' + organization, subject = 'did:pkh:eip155:31337:' + member;
const firstSlot = 1_800_000_000, intervalSeconds = 30, zero = '0x' + '0'.repeat(64);

async function fixture() {
  const { vault, sqlite } = sqliteVault();
  onTestFinished(() => sqlite.close());
  const agreementDigest = digest(), definitionDigest = digest(), policyDigest = digest();
  const scope = { issuer, organization, subject, profile: 'ap-account-v1' as const, credentialType: 'OrganizationMember' as const,
    steward: '0x' + 'ee'.repeat(20), requestDigest: digest(), mandateDigest: digest(),
    admittedAt: new Date((firstSlot - 200) * 1000).toISOString() };
  const evidence = { definitionDigest, policyDigest, agreementDigest, scopeDigest: accountDigest(scope),
    approvalDigest: digest(), consentDigest: digest(), admissionDigest: digest(), acceptanceDigest: digest(), controlDigest: digest(),
    membershipEpoch: 1, membershipUntil: firstSlot + 1000, credentialValidFrom: firstSlot - 10, credentialValidUntil: firstSlot + 900 };
  const reservation = accountDigest({ organization, member, membershipEpoch: 1, profile: scope.profile, type: scope.credentialType });
  const ref = { reservation, bindingDigest: accountDigest({ reservation, evidence }) }, slots = { revocation: 4, suspension: 13 };
  const order = { ...ref, ...scope, ...evidence, observedAt: firstSlot - 15, freshUntil: firstSlot + 45 };
  const released = vi.fn(async () => true), confirmed = vi.fn(async () => true);
  const build = vi.fn<MembershipStationPorts['build']>(async ({ slot, previous, commitments }) => {
    const previousDigest = previous ? accountDigest(previous.signed) : zero;
    const signed = { body: { issuer, agreementDigest, slot, previousDigest }, commitments };
    return { publication: { signed }, anchorDigest: accountDigest(signed), witnesses: commitments.map(leaf => ({ leaf })), queued: [] };
  });
  const ports: MembershipStationPorts = {
    issuer, definitionDigest, policyDigest, released, confirmed, build,
    store: organizationMemberStore({ owner, agreementDigest, vault, allow: async who => who === owner }),
    schedule: { agreementDigest, firstSlot, intervalSeconds, treeDepth: 2, maxAnchorDelaySeconds: 10, maxCredentialDelaySeconds: 90 },
    handles: ({ salt, slots }) => ({ revocation: accountDigest({ salt, r: slots.revocation }),
      suspension: accountDigest({ salt, s: slots.suspension }) }),
  };
  const station = organizationMemberStation(ports);
  const { salt, handles } = (await station.allocation({ ...ref, slots }))!;
  const body = accountCredentialBody({ issuer, subject, definitionDigest, claims: { member: true, organization },
    validFrom: firstSlot - 10, validUntil: firstSlot + 900, agreement: {
      digest: agreementDigest, termsContext: 'urn:test:members', chainId: 31337, maxSubjectControlSeconds: 60,
      maxHeadAgeSeconds: 60, maxAnchorDelaySeconds: 90, clockSkewSeconds: 0,
      definitions: [{ credentialType: 'OrganizationMember', definitionDigest, policyDigest, claims: ['member', 'organization'],
        acceptsClaims: c => c.organization === organization && c.member === true }],
    } });
  for (const entry of body.credentialStatus) entry.handle = handles[entry.statusPurpose];
  const signed = await secureAccountBody('ApCredentialV1', body, agreementDigest,
    { did: issuer, custodyEpoch: 1, signTypedData: async () => `0x${'ab'.repeat(65)}` });
  const pack = (value: object) => ({ ...ref, order, credential: encodeAccountObject(value),
    commitment: accountAnchorCommitment({ issuer, agreementDigest, salt, securedDigest: accountDigest(value) }) });
  const item = pack(signed);
  function draft(slot = firstSlot, previousDigest = zero) {
    const d = { agreementDigest, slot, previousDigest, jobs: [{ ...ref, commitment: item.commitment }] };
    return { ...d, operation: accountDigest(d) };
  }
  const seal = async () => {
    expect(await station.save(item)).toBe(true);
    const staged = await station.stage(draft());
    if (!staged) throw Error('Missing test batch');
    return { state: 'published' as const, slot: staged.slot, anchorDigest: staged.anchorDigest,
      operation: staged.operation, commitment: item.commitment };
  };
  return { station, ports, sqlite, draft, seal, item, ref, released, confirmed, build, pack, signed, salt, slots };
}

it('refuses a different issuer, claim, policy, status handle, commitment or reservation before saving', async () => {
  const { station, pack, signed, item, released } = await fixture();
  const claims = signed.credentialSubject;
  for (const change of [{ issuer: subject }, { definitionDigest: digest() }, { agreementDigest: digest() },
    { policyDigest: digest() }, { validUntil: new Date((firstSlot + 899) * 1000).toISOString().replace('.000Z', 'Z') },
    { credentialSubject: { ...claims, id: subject.replace('cd', 'ab') } }, { credentialSubject: { ...claims, id: issuer } }, { credentialSubject: { ...claims, role: 'leader' } },
    { credentialStatus: signed.credentialStatus.map(e => ({ ...e, handle: digest() })) }])
    expect(await station.save(pack({ ...signed, ...change }))).toBe(false);
  for (const change of [{ reservation: digest() }, { bindingDigest: digest() }, { commitment: digest() }])
    expect(await station.save({ ...item, ...change })).toBe(false);
  expect(released).not.toHaveBeenCalled();
  released.mockResolvedValue(false);
  expect(await station.save(item)).toBe(false);
});

it('requires a complete issuer proof, its assertion method and ordered status purposes', async () => {
  const { station, pack, signed, released } = await fixture();
  const { proof, ...unsigned } = signed;
  expect(await station.save(pack(unsigned))).toBe(false);
  for (const change of [{ proofValue: 'invalid' }, { proofPurpose: 'authentication' }, { verificationMethod: subject + '#account' }])
    expect(await station.save(pack({ ...signed, proof: { ...proof, ...change } }))).toBe(false);
  const credentialStatus = signed.credentialStatus.map(entry => ({ ...entry, statusPurpose: 'suspension' }));
  expect(await station.save(pack({ ...signed, credentialStatus }))).toBe(false);
  expect(released).not.toHaveBeenCalled();
});

it('withholds withdrawn jobs and preserves that decision on a batch retry', async () => {
  const { station, released, item, ref, draft, build } = await fixture();
  expect(await station.save(item)).toBe(true);
  released.mockResolvedValue(false);
  const sealed = await station.stage(draft());
  expect(sealed?.withheld).toEqual([ref.reservation]);
  expect(build.mock.calls[0]?.[0].commitments).toEqual([]);
  released.mockResolvedValue(true);
  expect(await station.stage(draft())).toEqual(sealed);
  expect(build).toHaveBeenCalledTimes(1);
  expect(await station.open(ref, { ...sealed!, state: 'published', commitment: item.commitment })).toBeNull();
});

it('requires a matching operation and independently confirmed predecessor', async () => {
  const { station, draft, seal, confirmed, build } = await fixture();
  expect(await station.stage(draft(firstSlot, digest()))).toBeNull();
  expect(build).not.toHaveBeenCalled();
  const first = await seal(), second = firstSlot + intervalSeconds;
  expect(await station.stage({ ...draft(), operation: digest() })).toBeNull();
  expect(await station.stage(draft(second, digest()))).toBeNull();
  for (const result of [false, 'unread' as never]) {
    confirmed.mockResolvedValue(result);
    expect(await station.stage(draft(second, first.anchorDigest))).toBeNull();
  }
  expect(build).toHaveBeenCalledTimes(1);
});

it('opens the encrypted original only for its bound, finalized receipt after restart', async () => {
  const { seal, ports, ref, item, salt, slots, sqlite, confirmed } = await fixture();
  const receipt = await seal(), station = organizationMemberStation(ports);
  const rows = sqlite.prepare('SELECT * FROM vault_objects').all();
  expect(rows).toHaveLength(3);
  for (const secret of [salt, item.credential, item.commitment, item.order.requestDigest, item.order.mandateDigest, subject]) expect(JSON.stringify(rows)).not.toContain(secret);
  const opened = await station.open(ref, receipt);
  expect(opened?.credential).toBe(item.credential);
  expect(decodeAccountObject(opened!.opening)).toEqual({ salt, slots, witness: { leaf: item.commitment } });
  for (const change of [{ bindingDigest: digest() }, { reservation: digest() }])
    expect(await station.open({ ...ref, ...change }, receipt)).toBeNull();
  for (const change of [{ operation: digest() }, { anchorDigest: digest() }, { commitment: digest() }, { slot: firstSlot + 1 }])
    expect(await station.open(ref, { ...receipt, ...change })).toBeNull();
  for (const result of [false, 'unread' as never]) {
    confirmed.mockResolvedValue(result);
    expect(await station.open(ref, receipt)).toBeNull();
  }
});

it('returns only the original private order and preserves the first observation on concurrent retries', async () => {
  const { station, ports, item, ref, pack, signed, released } = await fixture();
  const { order } = item;
  const job = { ...ref, agreementDigest: order.agreementDigest };
  expect(await station.deliveryOrder(job)).toBeNull();
  const retry = { ...item, order: { ...order, observedAt: firstSlot, freshUntil: firstSlot + 60 } };
  expect(await station.save(item)).toBe(true);
  expect(released).toHaveBeenCalledWith({ ...ref, credential: item.credential, commitment: item.commitment });
  const reopened = organizationMemberStation(ports);
  expect(await Promise.all([station.save(item), reopened.save(retry)])).toEqual([true, true]);
  expect(await reopened.deliveryOrder(job)).toEqual(order);
  expect(await ports.store.read('signed:' + ref.reservation)).toEqual(item);
  for (const change of [{ reservation: digest() }, { bindingDigest: digest() }, { agreementDigest: digest() }, { extra: true }])
    expect(await station.deliveryOrder({ ...job, ...change })).toBeNull();
  for (const change of [{ mandate: 'raw' }, { approvalDigest: digest() }, { observedAt: firstSlot + 46 }])
    expect(await station.save({ ...item, order: { ...order, ...change } })).toBe(false);
  const changed = pack({ ...signed, proof: { ...signed.proof, proofValue: '0x' + 'cd'.repeat(65) } });
  expect(await station.save(changed)).toBe(false);
  expect(await station.deliveryOrder(job)).toEqual(order);
});

it('keeps an older signed record available manually without adding an order for unattended delivery', async () => {
  const { station, ports, item, ref, seal } = await fixture();
  const { order, ...prior } = item;
  await ports.store.create('signed:' + ref.reservation, prior);
  const receipt = await seal();
  expect(await station.deliveryOrder({ ...ref, agreementDigest: order.agreementDigest })).toBeNull();
  expect(await station.open(ref, receipt)).toMatchObject({ credential: item.credential });
  expect(await ports.store.read('signed:' + ref.reservation)).toEqual(prior);
});
