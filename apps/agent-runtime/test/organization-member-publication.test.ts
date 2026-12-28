import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { createMembershipPublisher, type MembershipAnchor, type MembershipDraft,
  type MembershipPublisherPorts } from '../src/organization-member-publication.js';
import { testMembershipSql } from './organization-member-sql.js';

const hash = (n: number) => accountDigest({ n });
const agreementDigest = hash(39);
const job = (n: number) => ({
  agreementDigest, reservation: hash(n), bindingDigest: hash(n + 10), commitment: hash(n + 20),
  credentialValidFrom: 90, credentialValidUntil: 700,
});
const open: DatabaseSync[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

function sample() {
  const db = new DatabaseSync(':memory:');
  open.push(db);
  const state = { now: 90, next: 0 };
  const staged: MembershipDraft[] = [], sent: MembershipAnchor[] = [];
  const ports: MembershipPublisherPorts = {
    sql: testMembershipSql(() => db), now: () => state.now,
    schedule: { agreementDigest, firstSlot: 100, intervalSeconds: 30, maxAnchorDelaySeconds: 6,
      maxCredentialDelaySeconds: 50, treeDepth: 1 },
    async setAlarm(t) { state.next = t; },
    async stage(d) {
      staged.push(d);
      return { ...d, anchorDigest: accountDigest({ operation: d.operation }) };
    },
    async submitOnce(input) { sent.push(input); },
    async observe(slot) {
      const a = sent.find(x => x.slot === slot);
      return a ? { ...a, includedAt: slot } : 'absent';
    },
  };
  const reopen = () => createMembershipPublisher(ports);
  return { state, staged, sent, ports, reopen, publisher: reopen() };
}

it('keeps one alarm per interval from cold start through a full batch and back to empty', async () => {
  const { publisher, state, staged, sent, reopen } = sample();
  await publisher.arm();
  await publisher.alarm();
  expect(state.next).toBe(100000);
  expect(sent).toHaveLength(0);
  state.now = 100;
  await publisher.alarm();
  expect(state.next).toBe(130000);
  state.now = 102;
  expect(publisher.enqueue(job(1))).toBe(true);
  expect(publisher.enqueue(job(2))).toBe(true);
  expect(publisher.enqueue(job(3))).toBe(false);
  expect(reopen().enqueue(job(1))).toBe(true);
  expect(publisher.enqueue({ ...job(1), bindingDigest: hash(99) })).toBe(false);
  expect(publisher.enqueue({ ...job(3), commitment: job(1).commitment })).toBe(false);
  expect(publisher.receipt({ ...job(1), bindingDigest: hash(99) })).toBeNull();
  expect(publisher.receipt(job(1))).toEqual({ state: 'queued' });
  expect(state.next).toBe(130000);
  expect(sent).toHaveLength(1);
  state.now = 130;
  await Promise.all([publisher.alarm(), publisher.alarm()]);
  expect(reopen().receipt(job(1))).toMatchObject({ state: 'published', slot: 130, commitment: job(1).commitment });
  state.now = 160;
  await reopen().alarm();
  expect(staged.map(d => d.jobs.length)).toEqual([0, 2, 0]);
  expect(sent.map(x => x.slot)).toEqual([100, 130, 160]);
  expect(sent[2]?.previousDigest).toBe(sent[1]?.anchorDigest);
  expect(new Set(sent.map(x => JSON.stringify(x).length)).size).toBe(1);
  for (const a of sent) expect(Object.keys(a).sort()).toEqual(['agreementDigest', 'anchorDigest', 'previousDigest', 'slot']);
  expect(JSON.stringify(sent)).not.toContain(job(1).commitment);
  expect(state.next).toBe(190000);
});

it('reconciles lost chain acknowledgment after a restart without a second post', async () => {
  const { publisher, state, reopen, ports, sent, staged } = sample();
  await publisher.arm();
  expect(publisher.enqueue(job(1))).toBe(true);
  ports.submitOnce = async input => { sent.push(input); throw Error('reply lost'); };
  state.now = 100;
  await expect(publisher.alarm()).rejects.toThrow('reply lost');
  expect(state.next).toBe(101000);
  expect(publisher.receipt(job(1))).toEqual({ state: 'queued' });
  state.now = 109;
  await reopen().alarm();
  expect(reopen().receipt(job(1))).toMatchObject({ state: 'published' });
  expect(sent).toHaveLength(1);
  expect(staged).toHaveLength(1);
  expect(state.next).toBe(130000);
});

it('pins the operation before staging and refuses a conflicting or late reply', async () => {
  const { publisher, state, reopen, ports, sent, staged } = sample();
  await publisher.arm();
  const stage = ports.stage;
  ports.stage = async d => ({ ...await stage(d)!, ...d, anchorDigest: hash(1), previousDigest: hash(9) });
  state.now = 100;
  await expect(publisher.alarm()).rejects.toThrow();
  ports.stage = async d => { state.now = 108; return stage(d); };
  await expect(reopen().alarm()).rejects.toThrow();
  expect(staged[0]).toEqual(staged[1]);
  expect(sent).toHaveLength(0);
  await expect(reopen().alarm()).rejects.toThrow('Missed');
});

it('does not reset an absent or changed clock and cannot introduce an additional late slot', async () => {
  const { publisher, state, ports, reopen, sent } = sample();
  expect(() => publisher.enqueue(job(1))).toThrow();
  await publisher.arm();
  expect(publisher.enqueue({ ...job(1), agreementDigest: hash(4) })).toBe(false);
  expect(publisher.enqueue({ ...job(1), credentialValidUntil: 106 })).toBe(false);
  expect(publisher.enqueue({ ...job(1), credentialValidFrom: 50 })).toBe(false);
  expect(publisher.enqueue({ ...job(1), credentialValidFrom: 91 })).toBe(false);
  ports.schedule.intervalSeconds = 31;
  await expect(reopen().arm()).rejects.toThrow();
  state.now = 130;
  await expect(publisher.alarm()).rejects.toThrow('Missed');
  expect(sent).toHaveLength(0);
});

it.each(['pending', 'unavailable', 'early', 'late', 'fork', 'other agreement', 'other slot'])(
  'withholds the entire batch with %s evidence', async fault => {
    const { publisher, state, sent, ports } = sample();
    await publisher.arm();
    expect(publisher.enqueue(job(1))).toBe(true);
    state.now = 100;
    ports.observe = async slot => {
      if (fault === 'pending') return 'pending';
      if (fault === 'unavailable') return null;
      const a = sent[0];
      if (!a) return 'absent';
      return { ...a, slot: fault === 'other slot' ? slot + 1 : slot, agreementDigest: fault === 'other agreement' ? hash(88) : agreementDigest,
        anchorDigest: fault === 'fork' ? hash(77) : a.anchorDigest, includedAt: fault === 'early' ? slot - 1 : fault === 'late' ? slot + 7 : slot };
    };
    await expect(publisher.alarm()).rejects.toThrow();
    expect(publisher.receipt(job(1))).toEqual({ state: 'queued' });
    if (fault === 'pending' || fault === 'unavailable') expect(sent).toHaveLength(0);
  });

it('keeps retrying a late confirmation before the successor is due and detects broken history', async () => {
  const { publisher, state, ports, sent, reopen } = sample();
  await publisher.arm();
  const observe = ports.observe;
  ports.observe = async slot => sent.length ? 'pending' : observe(slot);
  state.now = 100;
  await expect(publisher.alarm()).rejects.toThrow('Awaiting');
  state.now = 107;
  await expect(reopen().alarm()).rejects.toThrow('Awaiting');
  expect(state.next).toBe(108000);
  state.now = 108;
  ports.observe = observe;
  await reopen().alarm();
  expect(state.next).toBe(130000);
  expect(sent).toHaveLength(1);
  ports.sql.exec('UPDATE membership_slots SET anchor=? WHERE slot=100', hash(2));
  await expect(reopen().alarm()).rejects.toThrow('Broken');
});

it('withholds a withdrawn job without delaying or disclosing other members in the batch', async () => {
  const { publisher, ports, reopen, sent, state } = sample();
  await publisher.arm();
  expect(publisher.enqueue(job(1))).toBe(true);
  expect(publisher.enqueue(job(2))).toBe(true);
  ports.stage = async d => ({ ...d, anchorDigest: hash(40), withheld: [job(1).reservation] });
  state.now = 100;
  await publisher.alarm();
  expect(reopen().receipt(job(1))).toBeNull();
  expect(reopen().receipt(job(2))?.state).toBe('published');
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent)).not.toContain(job(1).reservation);
  expect(state.next).toBe(130000);
});
