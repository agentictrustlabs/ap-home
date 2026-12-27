// THE LEDGER OF AN EVIDENCE WORKER, over one Durable Object's storage (Ring 0 spec 465 §6.2.3 "Where it runs":
// "Workers in the operator's account, with a Durable Object for the ledger").
//
// It is the Worker form of the Node authority's sqlite ledger (ledger.ts): commitments and attempt ids only. Three
// things are kept, each until it can no longer matter:
//   claim     which attempt holds a mandate's single use (delegation `MandateUseLedger.claim`); the first wins;
//   consume   keys that are spent once, all of them or none (an approved order, an issuance operation, a child);
//   keep      one value per key while it is live (the approver's derived child, so a repeated read is the same wire);
//   receipt   which issuance a mailbox receipt was spent for (`MailboxReceiptLedger.claim`); the first wins.
//
// SERVING PLANE (ADR-0055). Nothing here is a record of a person or a credential: the credential is in the holder's
// vault and the issuance in the issuer's. If the object were wiped, a child mandate or a receipt still inside its
// 300 seconds could be used once more for the SAME credential, and the issuer vault's own reservation refuses a
// second one. That is a rebuild, not a loss.
//
// A Durable Object runs one event at a time and its storage reads and writes do not let another event in, so each
// method below is atomic as long as it awaits nothing but storage.
import { intentDigest, type MandateUseLedger } from '@agenticprimitives/delegation';
import type { MailboxReceiptLedger } from '../estate-credential-types.js';

export interface LedgerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options?: { limit?: number }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
interface Entry<T = string> { value: T; until: number }

/** How long a spent key is remembered. Evidence, mandates and receipts each end within 300 seconds. */
export const LEDGER_RETENTION_SECONDS = 24 * 60 * 60;
const SWEEP_SECONDS = 60 * 60;

export function objectLedger(storage: LedgerStorage, now: () => number = () => Math.floor(Date.now() / 1000)) {
  const arm = async () => { if (await storage.getAlarm() === null) await storage.setAlarm((now() + SWEEP_SECONDS) * 1000); };
  const live = async <T>(key: string): Promise<Entry<T> | undefined> => {
    const entry = await storage.get<Entry<T>>(key);
    return entry && entry.until > now() ? entry : undefined;
  };
  /** The first value written for `key` while it is live, whoever asks. */
  async function first<T>(key: string, value: T, until: number): Promise<T> {
    const held = await live<T>(key);
    if (held) return held.value;
    await storage.put(key, { value, until } satisfies Entry<T>);
    await arm();
    return value;
  }
  return {
    /** The attempt that first claimed this use holds it. A retry by the same attempt is the same use. */
    async claim(input: { mandateRef: string; stepNonce: string; holder: string }): Promise<boolean> {
      const { mandateRef, stepNonce, holder } = input;
      if (typeof holder !== 'string' || !holder || holder.length > 128) return false;
      return await first('use:' + intentDigest({ type: 'verify', mandateRef, stepNonce }), holder, now() + LEDGER_RETENTION_SECONDS) === holder;
    },
    /** Spend every key, or none. False when any one was already spent. */
    async consume(keys: readonly string[]): Promise<boolean> {
      if (!Array.isArray(keys) || !keys.length || keys.length > 8 || keys.some(k => typeof k !== 'string' || !k || k.length > 512)) return false;
      const ids = keys.map(key => 'spent:' + intentDigest({ type: 'consume', key }));
      if (new Set(ids).size !== ids.length) return false;
      for (const id of ids) if (await live(id)) return false;
      for (const id of ids) await storage.put(id, { value: 'used', until: now() + LEDGER_RETENTION_SECONDS } satisfies Entry);
      await arm();
      return true;
    },
    /** The value kept for `key`, or null when none is live. */
    async kept<T>(key: string): Promise<T | null> { return (await live<T>('kept:' + key))?.value ?? null; },
    /** Keep `value` for `key` until `until` (Unix seconds) unless one is already live; returns the one that is kept. */
    async keep<T>(key: string, value: T, until: number): Promise<T> {
      if (!Number.isSafeInteger(until) || until <= now()) throw Error('ledger_entry_expired');
      return first('kept:' + key, value, until);
    },
    /** `MailboxReceiptLedger.claim`: true when `jti` was never claimed, or was claimed by this same operation. */
    async claimReceipt(jti: string, operation: string, expiresAt: number): Promise<boolean> {
      if (typeof jti !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(jti) || typeof operation !== 'string' || !/^0x[0-9a-f]{64}$/.test(operation) ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= now()) return false;
      // Remembered past the receipt's own end: the receipt is refused from then on, whoever presents it.
      return await first('receipt:' + jti, operation, expiresAt + 600) === operation;
    },
    /** Forget what has ended and wake again while anything is left. */
    async sweep(): Promise<void> {
      const at = now();
      let left = 0;
      for (const [key, entry] of await storage.list<Entry<unknown>>({ limit: 1000 })) {
        if (!entry || typeof entry.until !== 'number' || entry.until <= at) await storage.delete(key);
        else left++;
      }
      if (left) await storage.setAlarm((at + SWEEP_SECONDS) * 1000);
    },
  };
}
export type ObjectLedger = ReturnType<typeof objectLedger>;

/** What the object answers over RPC: the ledger's methods, each a promise. */
export type LedgerObject = Pick<ObjectLedger, 'claim' | 'consume' | 'claimReceipt'> & {
  kept(key: string): Promise<unknown>;
  keep(key: string, value: unknown, until: number): Promise<unknown>;
};

/** The authority's ports over its ledger object. `begin`/`complete`/`release` are not this ledger's: an evidence
 *  attempt is final, as it is in the Node authority (ledger.ts). */
export function ledgerPorts(object: Pick<LedgerObject, 'claim' | 'consume' | 'claimReceipt'>) {
  const unsupported = async (): Promise<never> => { throw Error('evidence_attempt_is_final'); };
  const uses: MandateUseLedger = {
    claim: ({ mandateRef, stepNonce, holder }) => object.claim({ mandateRef, stepNonce, holder }),
    begin: unsupported, complete: unsupported, release: unsupported,
  };
  const receipts: MailboxReceiptLedger = { claim: (jti, operation, expiresAt) => object.claimReceipt(jti, operation, expiresAt) };
  return { uses, receipts, consume: (...keys: string[]) => object.consume(keys) };
}
