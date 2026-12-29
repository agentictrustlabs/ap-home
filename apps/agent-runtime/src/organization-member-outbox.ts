// Spec 470. The clock and the delivery service keep independent, private retry indexes.
// Every transfer names the original order. No queue entry grants permission to deliver.
import { z } from 'zod';
import { membershipDigest } from './organization-member-profile.js';
import type { MembershipSql } from './organization-member-sql.js';

export const membershipDeliveryJobSchema = z.strictObject({
  reservation: membershipDigest, bindingDigest: membershipDigest, agreementDigest: membershipDigest,
});
const second = z.int().nonnegative().max(253402300799);
const batchSize = 16;
const leaseSeconds = 30;
const attempts = 8;
export type MembershipDeliveryJob = Readonly<z.infer<typeof membershipDeliveryJobSchema>>;
export type MembershipDeliveryResult = 'delivered' | 'refused' | 'retry';
type Handoff = (job: MembershipDeliveryJob) => Promise<boolean>;

interface OutboxPorts {
  sql: MembershipSql;
  agreementDigest: string;
  now(): number;
  enabled(): boolean;
  published(job: MembershipDeliveryJob): boolean;
}

/** Lives in the publication object. Selection and confirmation run inside its existing transactions. */
export function membershipDeliveryOutbox(p: OutboxPorts) {
  const { sql, agreementDigest } = p;
  sql.transaction(() => {
    sql.exec(`CREATE TABLE IF NOT EXISTS membership_delivery_candidates (
      reservation TEXT PRIMARY KEY, binding TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT`);
    sql.exec(`CREATE TABLE IF NOT EXISTS membership_delivery_outbox (
      reservation TEXT PRIMARY KEY, binding TEXT NOT NULL, expires INTEGER NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
    ) STRICT`);
    sql.exec('CREATE INDEX IF NOT EXISTS membership_handoff_due ON membership_delivery_outbox(due,attempt)');
  });

  function select(reservation: string, binding: string, expires: number) {
    if (p.enabled()) sql.exec('INSERT INTO membership_delivery_candidates VALUES(?,?,?)', reservation, binding, expires);
  }

  function confirm(slot: number) {
    if (p.enabled()) {
      sql.exec(`INSERT INTO membership_delivery_outbox(reservation,binding,expires)
        SELECT q.reservation,q.binding,c.expires FROM membership_queue q
        JOIN membership_delivery_candidates c ON c.reservation=q.reservation AND c.binding=q.binding
        WHERE q.slot=? AND q.withheld=0 AND c.expires>?`, slot, second.parse(p.now()));
    }
    sql.exec(`DELETE FROM membership_delivery_candidates
      WHERE reservation IN (SELECT reservation FROM membership_queue WHERE slot=?)`, slot);
  }

  /** The transfer may fail independently of the clock. A lost acknowledgment repeats the same job. */
  async function drain(enqueue: Handoff): Promise<number> {
    if (!p.enabled()) return 0;
    const now = second.parse(p.now());
    const rows = sql.transaction(() => {
      sql.exec('DELETE FROM membership_delivery_outbox WHERE expires<=?', now);
      return sql.exec(`UPDATE membership_delivery_outbox SET due=?,attempt=attempt+1 WHERE reservation IN
        (SELECT reservation FROM membership_delivery_outbox WHERE due<=? ORDER BY due,attempt,reservation LIMIT ?)
        RETURNING reservation,binding,attempt,expires`, now + leaseSeconds, now, batchSize);
    });
    const results = await Promise.all(rows.map(async row => {
      const job = membershipDeliveryJobSchema.parse({ agreementDigest, reservation: row.reservation, bindingDigest: row.binding });
      let accepted = false;
      if (p.enabled() && second.parse(p.now()) < Number(row.expires) && p.published(job)) {
        try { accepted = await enqueue(Object.freeze(job)) === true; }
        catch { /* Only an affirmative durable receipt clears the event. */ }
      }
      if (!accepted) {
        sql.exec('UPDATE membership_delivery_outbox SET due=? WHERE reservation=? AND attempt=?',
          second.parse(p.now()), job.reservation, row.attempt!);
        return 0;
      }
      return sql.exec('DELETE FROM membership_delivery_outbox WHERE reservation=? AND attempt=? RETURNING reservation',
        job.reservation, row.attempt!).length;
    }));
    return results.reduce((sum, n) => sum + n, 0);
  }
  return { select, confirm, drain };
}

export interface MembershipDeliveryPorts {
  sql: MembershipSql;
  agreementDigest: string;
  now(): number;
  setAlarm(atMilliseconds: number): Promise<void>;
  /** Recheck the signed order, current decisions and grant on every attempt. Operate on the original bytes only. */
  deliver(job: MembershipDeliveryJob): Promise<MembershipDeliveryResult>;
}

/** A separate alarm per issuer and agreement. Explicit refusal and completed jobs cannot be reactivated by replay. */
export function createMembershipDeliveryQueue(p: MembershipDeliveryPorts) {
  const { sql } = p;
  const agreementDigest = membershipDigest.parse(p.agreementDigest);
  const now = () => second.parse(p.now());
  sql.transaction(() => {
    sql.exec(`CREATE TABLE IF NOT EXISTS membership_delivery_pin (id INTEGER PRIMARY KEY, agreement TEXT NOT NULL) STRICT`);
    sql.exec('INSERT OR IGNORE INTO membership_delivery_pin VALUES(1,?)', agreementDigest);
    if (sql.exec('SELECT agreement FROM membership_delivery_pin WHERE id=1')[0]?.agreement !== agreementDigest)
      throw Error('Membership delivery agreement changed');
    sql.exec(`CREATE TABLE IF NOT EXISTS membership_deliveries (
      reservation TEXT PRIMARY KEY, binding TEXT NOT NULL, result TEXT NOT NULL,
      attempt INTEGER NOT NULL, due INTEGER NOT NULL
    ) STRICT`);
    sql.exec('CREATE INDEX IF NOT EXISTS membership_delivery_due ON membership_deliveries(result,due)');
  });

  function state(input: MembershipDeliveryJob) {
    const parsed = membershipDeliveryJobSchema.safeParse(input);
    if (!parsed.success || parsed.data.agreementDigest !== agreementDigest) return null;
    const [r] = sql.exec('SELECT binding,result FROM membership_deliveries WHERE reservation=?', parsed.data.reservation);
    if (!r || r.binding !== parsed.data.bindingDigest) return null;
    return r.result === 'delivered' || r.result === 'refused' || r.result === 'pending' ? r.result : null;
  }

  async function arm() {
    const row = sql.exec("SELECT MIN(due) AS due FROM membership_deliveries WHERE result='pending'")[0];
    if (row?.due !== null) await p.setAlarm(second.parse(row?.due) * 1000);
  }

  async function enqueue(input: MembershipDeliveryJob): Promise<boolean> {
    const parsed = membershipDeliveryJobSchema.safeParse(input);
    if (!parsed.success || parsed.data.agreementDigest !== agreementDigest) return false;
    const job = parsed.data;
    const result = sql.transaction(() => {
      sql.exec(`INSERT INTO membership_deliveries VALUES(?,?,'pending',0,?) ON CONFLICT(reservation) DO NOTHING`,
        job.reservation, job.bindingDigest, now());
      return state(job);
    });
    // If the object died between writing and arming, the sender still has the event and will retry.
    if (result === 'pending') await arm();
    return result !== null;
  }

  async function alarm() {
    const t = now();
    const rows = sql.transaction(() => {
      // An interrupted final lease may have committed the deposit. Leave reconciliation to the holder.
      sql.exec(`UPDATE membership_deliveries SET result='refused'
        WHERE result='pending' AND attempt>=? AND due<=?`, attempts, t);
      return sql.exec(`UPDATE membership_deliveries SET attempt=attempt+1,due=? WHERE reservation IN
        (SELECT reservation FROM membership_deliveries WHERE result='pending' AND due<=?
        ORDER BY due,reservation LIMIT ?) RETURNING reservation,binding,attempt`, t + leaseSeconds, t, batchSize);
    });
    // Persist the recovery alarm BEFORE crossing the service boundary.
    await arm();
    await Promise.all(rows.map(async row => {
      const job = membershipDeliveryJobSchema.parse({ agreementDigest, reservation: row.reservation, bindingDigest: row.binding });
      const attempt = z.int().min(1).max(attempts).parse(row.attempt);
      let result: MembershipDeliveryResult;
      try { result = await p.deliver(Object.freeze(job)); }
      catch { result = 'retry'; }
      const terminal = result === 'delivered' || result === 'refused' ? result : attempt === attempts ? 'refused' : 'pending';
      const due = terminal === 'pending' ? now() + Math.min(leaseSeconds, 2 ** (attempt - 1)) : 0;
      // An earlier callback completing after a lease expired cannot overwrite the newer decision.
      sql.exec(`UPDATE membership_deliveries SET result=?,due=?
        WHERE reservation=? AND binding=? AND result='pending' AND attempt=?`,
        terminal, due, job.reservation, job.bindingDigest, attempt);
    }));
    if (rows.length) await arm();
  }
  return { state, enqueue, alarm };
}
