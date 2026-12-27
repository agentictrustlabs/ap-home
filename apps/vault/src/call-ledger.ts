// ONE VAULT CALL'S BOOKKEEPING, DONE TOGETHER (Ring 0 spec 466 L38).
//
// A call spends its nonce, counts its token and writes three audit rows. Each is a trip to the database and each waited
// for the one before it, about 160 ms beside a record that takes 10 ms. None needs another's answer. They now start
// when they are due, and `settled()` waits for all of them.
//
// The rule: NOTHING LEAVES AND NOTHING IS WRITTEN BEFORE `settled()`. A nonce or token already spent, or an audit row
// that could not be written, refuses the call exactly as it did when each was waited for in turn. Only a row that says
// a call was accepted is started early, and never before its nonce is known to be unspent.
import type { AuditEvent, AuditSink } from '@agenticprimitives/audit';
import type { JtiStore } from '@agenticprimitives/mcp-runtime';

export class CallRefused extends Error {
  constructor(readonly why: 'mac-replayed' | 'token-spent') { super(why); }
}

export class CallLedger {
  readonly #held: Promise<unknown>[] = [];
  #unspent: Promise<unknown> = Promise.resolve();
  constructor(private readonly after: (work: Promise<unknown>) => void) {}

  #hold<T>(work: Promise<T>): Promise<T> {
    work.catch(() => undefined); // it is waited for in `settled`
    this.#held.push(work);
    return work;
  }

  /** The nonce of the caller's stamp: single use. */
  nonces(store: JtiStore): JtiStore {
    return { ...store, trackUsage: async (jti, limit) => {
      this.#unspent = this.#hold(store.trackUsage(jti, limit).then((r) => { if (!r.allowed) throw new CallRefused('mac-replayed'); }));
      return { usage: 1, allowed: true };
    } };
  }

  /** The token's uses. The reservation decides; the early look before it only spared a chain read for a caller nobody
   *  had vouched for, and this one is stamped. A use whose commit is lost still counts against the limit. */
  uses(store: JtiStore): JtiStore {
    const reserveUsage = store.reserveUsage?.bind(store);
    return {
      ...store,
      peekConsumed: async () => false,
      trackUsage: async (jti, limit) => {
        this.#hold(store.trackUsage(jti, limit).then((r) => { if (!r.allowed) throw new CallRefused('token-spent'); }));
        return { usage: 1, allowed: true };
      },
      ...(reserveUsage ? { reserveUsage: async (jti: string, limit: number) => {
        const reserved = this.#hold(reserveUsage(jti, limit).then((r) => {
          if (!r.allowed || !r.reservation) throw new CallRefused('token-spent');
          return r.reservation;
        }));
        const later = (what: 'commit' | 'release') => async () => { this.after(reserved.then((r) => r[what](), () => undefined)); };
        return { allowed: true, reservation: { commit: later('commit'), release: later('release') } };
      } } : {}),
    } as JtiStore;
  }

  /** The audit sink. A refusal is written at once and waited for, as before. */
  audit(sink: AuditSink): AuditSink {
    return { write: async (event: AuditEvent) => {
      if (event.outcome !== 'success') return sink.write(event);
      const unspent = this.#unspent;
      this.#hold(unspent.then(() => sink.write(event)));
    } } as AuditSink;
  }

  /** Before a write, and before an answer. The nonce is judged first: a replay is told it is one. */
  async settled(): Promise<void> {
    await this.#unspent;
    for (let i = 0; i < this.#held.length; i++) await this.#held[i];
  }
}
