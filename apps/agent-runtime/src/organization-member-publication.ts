// Spec 470 §7. The alarm belongs to one issuer/agreement, independent of sign-ins or credential requests.
// SQLite holds an operational index only. Signed batches, pages and witnesses stay in the issuer vault.
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { membershipDeliveryOutbox } from './organization-member-outbox.js';
import { membershipDigest } from './organization-member-profile.js';
import type { MembershipSql } from './organization-member-sql.js';

const zero = '0x' + '0'.repeat(64);
const time = z.int().positive().max(253402300799);
const schedule = z.strictObject({
  agreementDigest: membershipDigest, firstSlot: time, intervalSeconds: time.max(0xffffffff),
  maxAnchorDelaySeconds: z.int().nonnegative(), maxCredentialDelaySeconds: time,
  treeDepth: z.int().min(1).max(16),
}).refine(p => p.maxAnchorDelaySeconds < p.intervalSeconds);
const job = z.strictObject({
  agreementDigest: membershipDigest, reservation: membershipDigest, bindingDigest: membershipDigest, commitment: membershipDigest,
  credentialValidFrom: time, credentialValidUntil: time,
});
export { schedule as membershipSchedule };
type Schedule = z.infer<typeof schedule>;
export type MembershipJob = z.infer<typeof job>;
type Batch = Pick<MembershipJob, 'reservation' | 'bindingDigest' | 'commitment'>[];
type Slot = { agreementDigest: string; slot: number; previousDigest: string };
export type MembershipAnchor = Slot & { anchorDigest: string };
export type MembershipDraft = Slot & { jobs: Batch; operation: string };
export interface MembershipPublisherPorts {
  sql: MembershipSql;
  schedule: Schedule;
  /** Only orders explicitly selected at intake and confirmed while enabled can be handed off. */
  automaticDelivery?: boolean;
  now(): number;
  setAlarm(atMilliseconds: number): Promise<void>;
  /** Make-or-read the exact private draft under operation. Check live release and current status pages,
   * sign a padded batch and persist every witness before returning. Never post from this call. */
  stage(input: MembershipDraft): Promise<(MembershipAnchor & { operation: string; withheld?: string[] }) | null>;
  /** Pinned issuer and registry. Reconcile repeats of the same anchor in the transaction service. */
  submitOnce(anchor: MembershipAnchor): Promise<void>;
  /** A trusted finalized chain read. Absence is distinct from an outage or unfinalized inclusion. */
  observe(slot: number): Promise<'absent' | 'pending' | null | {
    agreementDigest: string; slot: number; anchorDigest: string; includedAt: number;
  }>;
}

export function createMembershipPublisher(ports: MembershipPublisherPorts) {
  const { sql, now } = ports;
  const p = schedule.parse(ports.schedule);
  const { agreementDigest, firstSlot, intervalSeconds, maxAnchorDelaySeconds } = p;
  const pin = accountDigest(p);
  const tx = <T>(f: () => T) => sql.transaction(f);
  const clock = () => time.parse(now());
  const head = () => {
    const row = sql.exec('SELECT * FROM membership_clock WHERE id=1')[0];
    if (!row || row.pin !== pin || typeof row.slot !== 'number' || typeof row.previous !== 'string' ||
        row.slot < firstSlot || (row.slot - firstSlot) % intervalSeconds !== 0 ||
        (row.slot === firstSlot ? row.previous !== zero : !membershipDigest.safeParse(row.previous).success))
      throw Error('Missing or inconsistent membership clock');
    if (row.slot !== firstSlot) {
      const prior = row.slot - intervalSeconds;
      const [last] = sql.exec('SELECT anchor,included FROM membership_slots WHERE slot=?', prior);
      if (last?.anchor !== row.previous || typeof last.included !== 'number' ||
          last.included < prior || last.included > prior + maxAnchorDelaySeconds) throw Error('Broken membership history');
    }
    return { agreementDigest, slot: row.slot, previousDigest: row.previous };
  };
  tx(() => {
    sql.exec('CREATE TABLE IF NOT EXISTS membership_clock (id INTEGER PRIMARY KEY, pin TEXT NOT NULL, slot INTEGER NOT NULL, previous TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS membership_slots (slot INTEGER PRIMARY KEY, operation TEXT NOT NULL, anchor TEXT, included INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS membership_queue (reservation TEXT PRIMARY KEY, binding TEXT NOT NULL, commitment TEXT NOT NULL UNIQUE, job TEXT NOT NULL, slot INTEGER NOT NULL, withheld INTEGER NOT NULL DEFAULT 0)');
    sql.exec('CREATE INDEX IF NOT EXISTS membership_by_slot ON membership_queue(slot)');
  });

  const outbox = membershipDeliveryOutbox({
    sql, agreementDigest, now: clock, enabled: () => ports.automaticDelivery === true,
    published: ref => receipt(ref)?.state === 'published',
  });

  // Provision once before enrollment. Opening an existing object never reinitializes a lost clock.
  async function arm() {
    const next = tx(() => {
      if (clock() < firstSlot)
        sql.exec('INSERT OR IGNORE INTO membership_clock VALUES (1,?,?,?)', pin, firstSlot, zero);
      return head().slot;
    });
    await ports.setAlarm(next * 1000);
  }

  function enqueue(input: MembershipJob) {
    const parsed = job.safeParse(input);
    if (!parsed.success || parsed.data.agreementDigest !== agreementDigest) return false;
    const j = parsed.data, id = accountDigest(j);
    return tx(() => {
      const current = head().slot;
      const found = sql.exec('SELECT job FROM membership_queue WHERE reservation=? OR commitment=?', j.reservation, j.commitment);
      if (found.length) return found.length === 1 && found[0]?.job === id;
      const t = clock();
      if (t < j.credentialValidFrom || t > current + maxAnchorDelaySeconds) return false;
      // A job arriving at the boundary always belongs to the following batch, even on a delayed alarm.
      const slot = t < current ? current : current + intervalSeconds;
      const latest = slot + maxAnchorDelaySeconds;
      if (latest >= j.credentialValidUntil || latest > j.credentialValidFrom + p.maxCredentialDelaySeconds ||
          sql.exec('SELECT 1 FROM membership_slots WHERE slot=?', slot).length) return false;
      const count = sql.exec('SELECT COUNT(*) AS n FROM membership_queue WHERE slot=?', slot)[0]?.n;
      if (typeof count !== 'number' || count >= 2 ** p.treeDepth) return false;
      sql.exec('INSERT INTO membership_queue(reservation,binding,commitment,job,slot) VALUES (?,?,?,?,?)', j.reservation, j.bindingDigest, j.commitment, id, slot);
      outbox.select(j.reservation, j.bindingDigest, j.credentialValidUntil);
      return true;
    });
  }

  /** Private status for the issuer. No witness becomes eligible until the whole batch is confirmed. */
  function receipt(input: Pick<MembershipJob, 'reservation' | 'bindingDigest'>) {
    const current = head().slot;
    const [row] = sql.exec(`SELECT q.binding,q.commitment,q.slot,q.withheld,s.operation,s.anchor,s.included FROM membership_queue q
      LEFT JOIN membership_slots s ON s.slot=q.slot WHERE q.reservation=?`, input.reservation);
    if (!row) return { state: 'absent' } as const;
    if (row.binding !== input.bindingDigest || row.withheld !== 0) return null;
    if (row.included === null) return { state: 'queued' } as const;
    if (typeof row.slot !== 'number' || row.slot >= current || typeof row.included !== 'number' ||
        row.included < row.slot || row.included > row.slot + maxAnchorDelaySeconds) return null;
    return { state: 'published', slot: time.parse(row.slot), operation: membershipDigest.parse(row.operation),
      commitment: membershipDigest.parse(row.commitment), anchorDigest: membershipDigest.parse(row.anchor) } as const;
  }

  function seal() {
    const base = head(), { slot } = base;
    const jobs = sql.exec('SELECT reservation,binding,commitment FROM membership_queue WHERE slot=? ORDER BY reservation', slot)
      .map(r => ({ reservation: membershipDigest.parse(r.reservation), bindingDigest: membershipDigest.parse(r.binding),
        commitment: membershipDigest.parse(r.commitment) }));
    const operation = accountDigest({ ...base, jobs });
    const [row] = sql.exec('SELECT * FROM membership_slots WHERE slot=?', slot);
    if (!row) sql.exec('INSERT INTO membership_slots(slot,operation) VALUES (?,?)', slot, operation);
    else if (row.operation !== operation || row.included !== null) throw Error('Conflicting membership slot');
    return { draft: { ...base, jobs, operation }, saved: row?.anchor };
  }

  // Alarm handlers are at-least-once. A lost reply never selects another set of leaves or another root.
  async function tick() {
    const base = head(), { slot } = base;
    const end = slot + maxAnchorDelaySeconds;
    if (clock() < slot) return slot;
    const { draft, saved } = tx(seal);
    let anchorDigest = saved;
    if (anchorDigest == null) {
      if (clock() > end) throw Error('Missed membership slot');
      const staged = await ports.stage(draft);
      if (!staged || staged.operation !== draft.operation || staged.slot !== slot ||
          staged.previousDigest !== base.previousDigest || staged.agreementDigest !== agreementDigest ||
          !membershipDigest.safeParse(staged.anchorDigest).success) throw Error('Invalid private membership batch');
      // A withdrawal before sealing removes only that job. Empty and populated slots stay on the same clock.
      const withheld = z.array(membershipDigest).max(draft.jobs.length).optional().parse(staged.withheld) ?? [];
      if (new Set(withheld).size !== withheld.length) throw Error('Conflicting membership disposition');
      anchorDigest = staged.anchorDigest;
      tx(() => {
        const eligible = new Set(draft.jobs.map(j => j.reservation));
        const prior = sql.exec('SELECT anchor FROM membership_slots WHERE slot=?', slot)[0];
        if (prior?.anchor !== null || withheld.some(id => !eligible.has(id))) throw Error('Conflicting membership stage');
        for (const id of withheld) sql.exec('UPDATE membership_queue SET withheld=1 WHERE reservation=? AND slot=?', id, slot);
        const changed = sql.exec(`UPDATE membership_slots SET anchor=? WHERE slot=? AND operation=?
          AND included IS NULL AND (anchor IS NULL OR anchor=?) RETURNING slot`, staged.anchorDigest, slot, draft.operation, staged.anchorDigest);
        if (changed.length !== 1) throw Error('Conflicting membership anchor');
      });
    }
    const anchor = { ...base, anchorDigest: membershipDigest.parse(anchorDigest) };
    let read = await ports.observe(slot);
    if (read === 'absent') {
      const t = clock();
      if (t < slot || t > end) throw Error('Missed membership slot');
      // Only public fields cross this boundary, even when stage returns additional private metadata.
      await ports.submitOnce(anchor);
      read = await ports.observe(slot);
    }
    if (!read || typeof read === 'string') throw Error('Awaiting membership inclusion');
    const { includedAt } = read;
    if (read.slot !== slot || read.agreementDigest !== agreementDigest || read.anchorDigest !== anchor.anchorDigest ||
        !Number.isSafeInteger(includedAt) || includedAt < slot || includedAt > end || includedAt > clock())
      throw Error('Conflicting membership inclusion');
    return tx(() => {
      if (head().slot !== slot) return head().slot;
      const rows = sql.exec('UPDATE membership_slots SET included=? WHERE slot=? AND anchor=? AND included IS NULL RETURNING slot',
        includedAt, slot, anchor.anchorDigest);
      if (rows.length !== 1) throw Error('Missing membership anchor');
      outbox.confirm(slot);
      sql.exec('UPDATE membership_clock SET slot=?,previous=? WHERE id=1', slot + intervalSeconds, anchor.anchorDigest);
      return head().slot;
    });
  }
  let active: Promise<void> | undefined;
  async function run() {
    // Arm recovery before doing asynchronous work. A delayed receipt may be reconciled after the window.
    const t = clock(), slot = head().slot;
    await ports.setAlarm((t > slot + intervalSeconds + maxAnchorDelaySeconds ? t + intervalSeconds : t + 1) * 1000);
    await ports.setAlarm((await tick()) * 1000);
  }
  return { arm, enqueue, receipt, drain: outbox.drain, alarm: () => active ??= run().finally(() => { active = undefined; }) };
}
