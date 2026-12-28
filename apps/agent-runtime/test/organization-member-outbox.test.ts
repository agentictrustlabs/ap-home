import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { createMembershipDeliveryQueue, type MembershipDeliveryPorts } from '../src/organization-member-outbox.js';
import { testMembershipSql } from './organization-member-sql.js';

const hash = (n: number) => accountDigest({ n });
const agreementDigest = hash(1);
const job = { reservation: hash(2), bindingDigest: hash(3), agreementDigest };

function sample() {
  const folder = mkdtempSync(join(tmpdir(), 'membership-delivery-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const sql = testMembershipSql(() => new DatabaseSync(join(folder, 'jobs.sqlite')), true);
  const clock = { seconds: 100, alarm: 0 };
  const ports: MembershipDeliveryPorts = {
    sql, agreementDigest, now: () => clock.seconds, setAlarm: async t => { clock.alarm = t; },
    deliver: vi.fn<MembershipDeliveryPorts['deliver']>(async () => 'delivered'),
  };
  const open = () => createMembershipDeliveryQueue(ports);
  return { open, ports, clock, queue: open() };
}

it('durably deduplicates by reservation at admission and completion, even across restarts', async () => {
  const { queue, open, ports, clock } = sample();
  expect(queue.state(job)).toBeNull();
  expect(await Promise.all([queue.enqueue(job), open().enqueue(job)])).toEqual([true, true]);
  expect(clock.alarm).toBe(100000);
  expect(open().state(job)).toBe('pending');
  await Promise.all([queue.alarm(), open().alarm()]);
  expect(open().state(job)).toBe('delivered');
  expect(await open().enqueue(job)).toBe(true);
  clock.seconds = 140;
  await open().alarm();
  expect(ports.deliver).toHaveBeenCalledTimes(1);
  expect(ports.deliver).toHaveBeenCalledWith(job);
  const [row] = ports.sql.exec('SELECT * FROM membership_deliveries');
  expect(row).toEqual({ reservation: job.reservation, binding: job.bindingDigest, result: 'delivered', attempt: 1, due: 0 });
});

it('refuses the wrong agreement, conflicting digest, or additional data without admitting a second job', async () => {
  const { queue, ports } = sample();
  expect(await queue.enqueue(job)).toBe(true);
  for (const changed of [
    { ...job, credential: 'do not persist' }, { ...job, reservation: 'alice' },
    { ...job, bindingDigest: hash(90) }, { ...job, agreementDigest: hash(99) },
  ]) {
    expect(await queue.enqueue(changed)).toBe(false);
    expect(queue.state(changed)).toBeNull();
  }
  expect(() => createMembershipDeliveryQueue({ ...ports, agreementDigest: hash(99) })).toThrow();
  expect(ports.sql.exec('SELECT * FROM membership_deliveries')).toHaveLength(1);
  await queue.alarm();
  expect(ports.deliver).toHaveBeenCalledExactlyOnceWith(job);
});

it('re-arms after losing admission acknowledgment and retries an interrupted delivery with the identical reference', async () => {
  const { queue, open, ports, clock } = sample();
  const schedule = ports.setAlarm;
  ports.setAlarm = async () => { throw Error('alarm failed'); };
  await expect(queue.enqueue(job)).rejects.toThrow('alarm failed');
  expect(open().state(job)).toBe('pending');
  ports.setAlarm = schedule;
  expect(await open().enqueue(job)).toBe(true);
  expect(clock.alarm).toBe(100000);
  const first = vi.fn<MembershipDeliveryPorts['deliver']>()
    .mockRejectedValueOnce(Error('ack lost')).mockResolvedValueOnce('delivered');
  ports.deliver = first;
  await open().alarm();
  expect(clock.alarm).toBe(101000);
  expect(open().state(job)).toBe('pending');
  await open().alarm();
  expect(first).toHaveBeenCalledTimes(1);
  clock.seconds = 101;
  await open().alarm();
  expect(first.mock.calls).toEqual([[job], [job]]);
  expect(queue.state(job)).toBe('delivered');
});

it('does not let a late callback overwrite the decision after a lease expires', async () => {
  const { queue, open, ports, clock } = sample();
  await queue.enqueue(job);
  let release!: () => void;
  const held = new Promise<'refused'>(resolve => { release = () => resolve('refused'); });
  ports.deliver = vi.fn<MembershipDeliveryPorts['deliver']>().mockReturnValueOnce(held).mockResolvedValueOnce('delivered');
  const stale = queue.alarm();
  await vi.waitFor(() => expect(ports.deliver).toHaveBeenCalledTimes(1));
  expect(clock.alarm).toBe(130000);
  clock.seconds = 129;
  await open().alarm();
  expect(ports.deliver).toHaveBeenCalledTimes(1);
  clock.seconds = 130;
  await open().alarm();
  expect(open().state(job)).toBe('delivered');
  release();
  await stale;
  expect(open().state(job)).toBe('delivered');
});

it('stops on explicit refusal and never reopens that automatic job', async () => {
  const { queue, open, ports, clock } = sample();
  ports.deliver = vi.fn<MembershipDeliveryPorts['deliver']>(async () => 'refused');
  await queue.enqueue(job);
  await open().alarm();
  expect(queue.state(job)).toBe('refused');
  expect(await open().enqueue(job)).toBe(true);
  clock.seconds = 200;
  await open().alarm();
  expect(ports.deliver).toHaveBeenCalledTimes(1);
});

it('backs off transient failures, caps attempts and treats malformed replies as unconfirmed', async () => {
  const { queue, open, ports, clock } = sample();
  ports.deliver = vi.fn<MembershipDeliveryPorts['deliver']>().mockResolvedValueOnce('success' as never).mockResolvedValue('retry');
  await queue.enqueue(job);
  for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
    await open().alarm();
    expect(open().state(job)).toBe('pending');
    clock.seconds += delay;
    expect(clock.alarm).toBe(clock.seconds * 1000);
  }
  await open().alarm();
  expect(queue.state(job)).toBe('refused');
  clock.seconds += 100;
  await open().alarm();
  expect(ports.deliver).toHaveBeenCalledTimes(8);
});

it('does not postpone earlier retries when another order arrives and uses an independent deadline per job', async () => {
  const { queue, open, ports, clock } = sample();
  ports.deliver = async j => j.reservation === job.reservation ? 'retry' : 'delivered';
  await queue.enqueue(job);
  await queue.alarm();
  expect(clock.alarm).toBe(101000);
  const other = { ...job, reservation: hash(9) };
  await open().enqueue(other);
  expect(clock.alarm).toBe(100000);
  await open().alarm();
  expect(clock.alarm).toBe(101000);
  expect(open().state(other)).toBe('delivered');
  expect(open().state(job)).toBe('pending');
});
