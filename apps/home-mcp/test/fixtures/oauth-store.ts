import { DatabaseSync } from 'node:sqlite';
import { HomeMcpStoreDO, Store } from '../../src/store.js';

export function database() {
  const db = new DatabaseSync(':memory:');
  const state = { storage: { sql: { exec(sql: string, ...args: string[]) { return db.prepare(sql).all(...args); } },
    transactionSync<T>(run: () => T) {
      db.exec('BEGIN');
      try { const result = run(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    } } };
  const object = new HomeMcpStoreDO(state as never);
  return { open: () => new Store(object as never), db, object };
}
