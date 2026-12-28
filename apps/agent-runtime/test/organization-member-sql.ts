import type { DatabaseSync } from 'node:sqlite';
import type { MembershipSql } from '../src/organization-member-sql.js';

// Use one synchronous writer per service. Closing the file after every operation exercises cold restarts.
export function testMembershipSql(open: () => DatabaseSync, close = false): MembershipSql {
  let active: DatabaseSync | undefined;
  function use<T>(f: (db: DatabaseSync) => T): T {
    if (active) return f(active);
    const db = open();
    try { return f(db); } finally { if (close) db.close(); }
  }
  return {
    exec: (query, ...args) => use(db => db.prepare(query).all(...args) as ReturnType<MembershipSql['exec']>),
    transaction(run) {
      if (active) throw Error('Nested transaction');
      return use(db => {
        db.exec('BEGIN IMMEDIATE');
        active = db;
        try {
          const value = run();
          if (value instanceof Promise) throw Error('Expected a synchronous transaction');
          db.exec('COMMIT');
          return value;
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        finally { active = undefined; }
      });
    },
  };
}
