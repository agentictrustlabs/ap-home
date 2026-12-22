// An authority instance has one durable, local replay ledger. It contains
// commitments and attempt IDs only. Losing it requires operator recovery.
import { DatabaseSync } from 'node:sqlite';
import type { MandateUseLedger } from '@agenticprimitives/delegation';
import { intentDigest } from '@agenticprimitives/delegation';

export function evidenceLedger(db: DatabaseSync, initialize = false) {
  db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000');
  if (initialize) db.exec('CREATE TABLE releases (id TEXT PRIMARY KEY, attempt TEXT NOT NULL) STRICT');
  const insert = db.prepare('INSERT OR IGNORE INTO releases (id, attempt) VALUES (?,?)');
  const read = db.prepare('SELECT attempt FROM releases WHERE id = ?');
  // The AP verifier calls claim for each fresh check. A retry within the
  // same attempt must still present a live wire. No automatic handover.
  const unsupported = async (): Promise<never> => { throw Error('evidence_attempt_is_final'); };
  const uses: MandateUseLedger = {
    async claim({ mandateRef, stepNonce, holder }) {
      const id = intentDigest({ type: 'verify', mandateRef, stepNonce });
      insert.run(id, holder);
      return read.get(id)?.attempt === holder;
    },
    begin: unsupported, complete: unsupported, release: unsupported,
  };
  function consume(...keys: string[]) {
    if (!keys.length) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of keys) {
        if (insert.run(intentDigest({ type: 'consume', key }), 'used').changes !== 1) {
          db.exec('ROLLBACK');
          return false;
        }
      }
      db.exec('COMMIT');
      return true;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { uses, consume };
}
