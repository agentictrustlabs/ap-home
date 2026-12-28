// Spec 470. Disposable custody, evidence, authenticated account reads and store. The PKH typed
// data, proof checks, canonical encoding, SQLite transactions and recovery are the product path.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  accountAnchorCommitment, accountDigest, accountProofDigest, decodeAccountObject,
  newAccountAnchorSalt as digest, type AccountAgreementPins,
} from '@agenticprimitives/verifiable-credentials/account';
import { createMembershipPublisher } from '../src/organization-member-publication.js';
import { membershipScope } from '../src/organization-member-profile.js';
import {
  createOrganizationMemberSigner, type MembershipSigningPorts, type MembershipSigningReceipt,
  type MembershipSigningRequest,
} from '../src/organization-member-signing.js';
import { testMembershipSql } from './organization-member-sql.js';

const start = 1_800_000_000, chainId = 31337;
const org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), steward = '0x' + '3'.repeat(40);
const profile = 'ap-account-v1', identity = membershipScope(chainId, org, member, profile);
const { organization, issuer, subject, credentialType } = identity;
const signature = `0x${'aa'.repeat(65)}` as const;

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'membership-signing-'));
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  const sql = testMembershipSql(() => new DatabaseSync(join(temp, 'signed.sqlite')), true);
  const clock = { now: start, epoch: 4 };
  const definitionDigest = digest(), policyDigest = digest(), agreementDigest = digest();
  const agreement: AccountAgreementPins = {
    digest: agreementDigest, chainId, termsContext: 'urn:example:membership',
    definitions: [{ credentialType, definitionDigest, policyDigest, claims: ['member', 'organization'],
      acceptsClaims: c => c.member === true && c.organization === organization }],
    maxHeadAgeSeconds: 15, maxAnchorDelaySeconds: 40, clockSkewSeconds: 0, maxSubjectControlSeconds: 60,
  };
  const scope = { ...identity, steward, requestDigest: digest(), mandateDigest: digest(), admittedAt: new Date((start - 60) * 1000).toISOString() };
  const evidence = { definitionDigest, policyDigest, agreementDigest, scopeDigest: accountDigest(scope),
    approvalDigest: digest(), consentDigest: digest(), admissionDigest: digest(), acceptanceDigest: digest(), controlDigest: digest(),
    membershipEpoch: 2, membershipUntil: start + 3600, credentialValidFrom: start, credentialValidUntil: start + 1800 };
  const reservation = accountDigest({ organization, member, membershipEpoch: 2, profile, type: credentialType });
  const bindingDigest = accountDigest({ reservation, evidence });
  const order = { ...scope, ...evidence, reservation, bindingDigest, observedAt: start, freshUntil: start + 60 };
  const release = { reservation, bindingDigest, freshUntil: order.freshUntil, slots: { revocation: 91, suspension: 9 } };
  const allocation = { salt: digest(), handles: { revocation: digest(), suspension: digest() } };
  const receipts = new Map<string, MembershipSigningReceipt>();
  const submit = vi.fn(async (q: MembershipSigningRequest): Promise<MembershipSigningReceipt> => {
    const answer = { state: 'signed', digest: q.digest, signature } as const;
    receipts.set(q.operation, answer);
    return answer;
  });
  const save = vi.fn<MembershipSigningPorts['save']>(async () => true);
  const enqueue = vi.fn<MembershipSigningPorts['enqueue']>(async () => true);
  const read = vi.fn<MembershipSigningPorts['accounts']['readAccountSignature']>(async () => ({
    kind: 'smart-agent', block: { number: 9n, timestamp: clock.now, hash: digest() }, signatureValid: true, custodyEpoch: clock.epoch,
  }));
  const ports: MembershipSigningPorts = {
    sql, agreement, issuer, definitionDigest, now: () => clock.now, accounts: { readAccountSignature: read },
    async revalidate() { return release; }, async claims() { return { member: true, organization }; },
    async allocation() { return allocation; },
    custody: { async epoch() { return clock.epoch; }, async lookup(key) { return receipts.get(key) ?? { state: 'absent' }; }, submit },
    save, enqueue,
  };
  const run = (input = order) => createOrganizationMemberSigner(ports).signOnce(input);
  return { run, order, clock, release, allocation, sql, receipts, ports, save, enqueue, submit, read };
}

it('serializes concurrent requests across cold starts and sends only a bound commitment to the queue', async () => {
  const f = fixture();
  const results = await Promise.all([f.run(), f.run(), f.run()]);
  expect(results).toContain('signed');
  expect(results).not.toContain('refused');
  expect(await f.run()).toBe('signed');
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.save).toHaveBeenCalledTimes(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  const [{ operation, typed, body, digest: submitted }] = f.submit.mock.calls[0]!;
  expect(typed.primaryType).toBe('ApCredentialV1');
  expect(submitted).toBe(accountProofDigest(typed));
  expect(typed.domain).toMatchObject({ chainId, verifyingContract: org });
  expect(body.credentialSubject).toEqual({ id: subject, organization, member: true });
  expect(f.read).toHaveBeenCalledWith({ chainId, address: org, at: 'head', digest: submitted, signature });
  const { credential, commitment, reservation, bindingDigest, order } = f.save.mock.calls[0]![0];
  expect(order).toEqual(f.order);
  const signed = decodeAccountObject(credential)!;
  expect(signed).toMatchObject({ ...body, proof: { custodyEpoch: 4, proofValue: signature } });
  expect(commitment).toBe(accountAnchorCommitment({ issuer, salt: f.allocation.salt,
    securedDigest: accountDigest(signed), agreementDigest: f.ports.agreement.digest }));
  expect(f.enqueue.mock.calls[0]![0]).toEqual({ reservation, bindingDigest, commitment, agreementDigest: f.ports.agreement.digest,
    credentialValidFrom: start, credentialValidUntil: start + 1800 });
  const index = f.sql.exec('SELECT * FROM membership_signing');
  expect(index).toMatchObject([{ operation, queued: 1 }]);
  for (const secret of [credential, signature, f.allocation.salt, f.order.requestDigest, subject, org, steward]) {
    expect(JSON.stringify(index).includes(secret)).toBe(false);
  }
});

it('recovers a lost custody response without another submission, including a fresh observation', async () => {
  const f = fixture();
  f.submit.mockImplementationOnce(async ({ operation, digest }) => {
    f.receipts.set(operation, { state: 'signed', digest, signature });
    throw Error('lost reply');
  });
  expect(await f.run()).toBe('refused');
  expect(f.save).not.toHaveBeenCalled();
  f.clock.now += 6;
  expect(await f.run({ ...f.order, observedAt: f.clock.now, freshUntil: f.clock.now + 60 })).toBe('signed');
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.save).toHaveBeenCalledTimes(1);
});

it('releases an interrupted lease only after authoritative absence and keeps all signing inputs unchanged', async () => {
  const f = fixture();
  f.submit.mockRejectedValueOnce(Error('before dispatch'));
  expect(await f.run()).toBe('refused');
  expect(await f.run()).toBe('pending');
  f.clock.now += 5;
  const lookup = f.ports.custody.lookup;
  f.ports.custody.lookup = async () => { throw Error('unknown'); };
  expect(await f.run()).toBe('refused');
  expect(f.submit).toHaveBeenCalledTimes(1);
  f.ports.custody.lookup = lookup;
  expect(await f.run()).toBe('signed');
  expect(f.submit.mock.calls[0]).toEqual(f.submit.mock.calls[1]);
});

it('recovers both lost persistence acknowledgments using the original secured bytes and status handles', async () => {
  const f = fixture();
  f.save.mockResolvedValueOnce(false);
  f.enqueue.mockRejectedValueOnce(Error('lost queue acknowledgment'));
  expect(await f.run()).toBe('pending');
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(await f.run()).toBe('pending');
  expect(await f.run()).toBe('signed');
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.save.mock.calls[0]).toEqual(f.save.mock.calls[2]);
  expect(f.enqueue.mock.calls[0]).toEqual(f.enqueue.mock.calls[1]);
});

it('rejects modified subject, approval, reservation, policy, binding or authorization without signing', async () => {
  const f = fixture();
  for (const patch of [{ subject: issuer }, { issuer: subject }, { approvalDigest: digest() }, { consentDigest: digest() },
    { reservation: digest() }, { bindingDigest: digest() }, { policyDigest: digest() }, { membershipEpoch: 3 },
    { credentialValidUntil: f.order.credentialValidUntil - 1 }, { freshUntil: start }, { observedAt: start + 1 }]) {
    expect(await f.run({ ...f.order, ...patch })).toBe('refused');
  }
  f.ports.claims = async () => ({ organization: 'other', member: true });
  expect(await f.run()).toBe('refused');
  f.ports.claims = async () => ({ organization, member: true });
  f.ports.custody.lookup = async () => { f.ports.revalidate = async () => null; return { state: 'absent' }; };
  expect(await f.run()).toBe('refused');
  expect(f.submit).not.toHaveBeenCalled();
});

it('does not stage credentials when approval expires during signing or is withdrawn during account verification', async () => {
  const f = fixture();
  f.submit.mockImplementationOnce(async ({ digest }) => {
    f.clock.now = f.order.freshUntil;
    return { state: 'signed', signature, digest };
  });
  expect(await f.run()).toBe('refused');
  expect(f.save).not.toHaveBeenCalled();
  const g = fixture();
  g.read.mockImplementationOnce(async () => {
    g.ports.revalidate = async () => null;
    return { kind: 'smart-agent', block: { number: 9n, timestamp: start, hash: digest() }, signatureValid: true, custodyEpoch: 4 };
  });
  expect(await g.run()).toBe('refused');
  expect(g.save).not.toHaveBeenCalled();
});

it.each(['foreign digest', 'invalid signature', 'old head', 'unavailable account', 'epoch mismatch', 'invalid account'] as const)(
  'withholds delivery on %s', async problem => {
    const f = fixture();
    if (problem === 'foreign digest') f.submit.mockResolvedValueOnce({ state: 'signed', signature, digest: digest() });
    if (problem === 'invalid signature') f.submit.mockImplementationOnce(async ({ digest }) => ({ state: 'signed', signature: '0x01', digest }));
    if (problem === 'unavailable account') f.read.mockResolvedValueOnce({ kind: 'unread', reason: 'no head' });
    if (problem === 'old head' || problem === 'epoch mismatch' || problem === 'invalid account') {
      f.read.mockResolvedValueOnce({ kind: 'smart-agent', signatureValid: problem !== 'invalid account',
        custodyEpoch: problem === 'epoch mismatch' ? 3 : 4,
        block: { number: 9n, timestamp: problem === 'old head' ? start - 16 : start, hash: digest() } });
    }
    expect(await f.run()).toBe('refused');
    expect(f.save).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
  },
);

it.each(['credential id', 'allocation', 'slot', 'epoch', 'expired anchor'] as const)(
  'refuses to change an existing plan after a change to %s', async change => {
    const f = fixture();
    f.ports.custody.lookup = async () => { throw Error('transport'); };
    expect(await f.run()).toBe('refused');
    if (change === 'credential id') f.sql.exec('UPDATE membership_signing SET credential=?', 'urn:uuid:' + crypto.randomUUID());
    if (change === 'allocation') f.allocation.salt = digest();
    if (change === 'slot') f.release.slots.suspension++;
    if (change === 'epoch') f.clock.epoch++;
    if (change === 'expired anchor') f.clock.now += 41;
    f.ports.custody.lookup = async () => ({ state: 'absent' });
    expect(await f.run()).toBe('refused');
    expect(f.submit).not.toHaveBeenCalled();
  },
);

it.each(['pending', 'signed'] as const)('does not dispatch again when a known %s operation disappears', async state => {
  const f = fixture();
  f.submit.mockImplementationOnce(async ({ digest }) => state === 'pending'
    ? { state } : { state, digest, signature: '0x01' });
  expect(await f.run()).toBe(state === 'pending' ? 'pending' : 'refused');
  f.clock.now += 6;
  expect(await f.run()).toBe('refused');
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.save).not.toHaveBeenCalled();
});

it('keeps the shorter service deadline and will not enqueue after withdrawal during protected save', async () => {
  const f = fixture();
  f.release.freshUntil = start + 10;
  f.save.mockImplementationOnce(async () => {
    f.ports.revalidate = async () => null;
    return true;
  });
  expect(await f.run()).toBe('refused');
  expect(f.submit.mock.calls[0]![0].deadline).toBe(start + 10);
  expect(f.enqueue).not.toHaveBeenCalled();
});

it('blocks a conflicting signature for the same statement after a lost storage response', async () => {
  const f = fixture();
  f.save.mockResolvedValueOnce(false);
  expect(await f.run()).toBe('pending');
  const { operation, digest } = f.submit.mock.calls[0]![0];
  f.receipts.set(operation, { state: 'signed', digest, signature: `0x${'bb'.repeat(65)}` });
  expect(await f.run()).toBe('refused');
  expect(f.save).toHaveBeenCalledTimes(1);
  expect(f.enqueue).not.toHaveBeenCalled();
});

it('refuses contradictory absence and invalid release metadata before dispatch', async () => {
  const f = fixture();
  f.ports.custody.lookup = async () => ({ state: 'absent', signature });
  expect(await f.run()).toBe('refused');
  expect(f.submit).not.toHaveBeenCalled();
  const g = fixture();
  g.release.slots.revocation = -1;
  expect(await g.run()).toBe('refused');
  expect(g.submit).not.toHaveBeenCalled();
});

it.each(['future', 'aged during read'] as const)('refuses a chain head that is %s', async kind => {
  const f = fixture();
  f.read.mockImplementationOnce(async () => {
    if (kind === 'aged during read') f.clock.now += 16;
    const timestamp = start + (kind === 'future' ? 1 : 0);
    return { kind: 'smart-agent', block: { number: 9n, timestamp, hash: digest() }, signatureValid: true, custodyEpoch: 4 };
  });
  expect(await f.run()).toBe('refused');
  expect(f.save).not.toHaveBeenCalled();
});

it('does not reuse an old absence when a concurrent dispatch lease expires during the lookup', async () => {
  const f = fixture();
  f.submit.mockRejectedValueOnce(Error('lost custody response'));
  let unblock!: () => void, ready!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const started = new Promise<void>(resolve => { ready = resolve; });
  let first = true;
  f.ports.custody.lookup = async () => {
    if (first) { first = false; ready(); await blocked; }
    return { state: 'absent' };
  };
  const slow = f.run();
  await started;
  expect(await f.run()).toBe('refused');
  f.clock.now += 6;
  unblock();
  expect(await slow).toBe('pending');
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it('permanently refuses a job when a custody response misses the last eligible publication slot', async () => {
  const f = fixture();
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  const publisher = createMembershipPublisher({
    sql: testMembershipSql(() => db), now: f.ports.now,
    schedule: { agreementDigest: f.ports.agreement.digest, firstSlot: start + 1, intervalSeconds: 30,
      maxAnchorDelaySeconds: 10, maxCredentialDelaySeconds: f.ports.agreement.maxAnchorDelaySeconds, treeDepth: 1 },
    async setAlarm() {}, async stage() { return null; }, async submitOnce() {}, async observe() { return 'absent'; },
  });
  await publisher.arm();
  f.enqueue.mockImplementation(publisher.enqueue);
  f.submit.mockImplementationOnce(async ({ digest, operation }) => {
    // The next slot now ends 41 seconds after validFrom. The approved anchor limit is 40.
    f.clock.now += 1;
    const answer = { state: 'signed', digest, signature } as const;
    f.receipts.set(operation, answer);
    return answer;
  });
  expect(await f.run()).toBe('refused');
  expect(publisher.receipt(f.order)).toEqual({ state: 'absent' });
  expect(await f.run()).toBe('refused');
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it('treats an unreadable queue response as unresolved and retries only the identical job', async () => {
  const f = fixture();
  f.enqueue.mockResolvedValueOnce({} as unknown as boolean);
  expect(await f.run()).toBe('pending');
  expect(f.sql.exec('SELECT queued FROM membership_signing')).toEqual([{ queued: 0 }]);
  expect(await f.run()).toBe('signed');
  expect(f.enqueue.mock.calls[0]).toEqual(f.enqueue.mock.calls[1]);
  expect(f.submit).toHaveBeenCalledTimes(1);
});
