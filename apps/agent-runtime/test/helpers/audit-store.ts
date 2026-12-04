// The runtime's audit store over a real SQLite (node:sqlite) shaped as D1 — the table is created by the code under test
// (`ensureAuditTable`), so the stored shape is the production one. Switches: the store is down, and `size_after`.
import { DatabaseSync } from 'node:sqlite';
export { FakeR2 } from '@ap-home/shared/fixtures/fake-r2';

export interface SqliteD1 {
  db: D1Database;
  sqlite: DatabaseSync;
  /** every statement throws (the database is unreachable) */
  down: boolean;
  /** INSERTs throw, everything else works */
  failInserts: boolean;
  /** the next N INSERTs throw a TRANSIENT D1 error ("overloaded") */
  transientInserts: number;
  sizeAfter: number | undefined;
}

export function sqliteD1(): SqliteD1 {
  const sqlite = new DatabaseSync(':memory:');
  const h: SqliteD1 = { db: undefined as unknown as D1Database, sqlite, down: false, failInserts: false, transientInserts: 0, sizeAfter: undefined };
  h.db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const guard = () => {
        if (h.down) throw new Error('D1_ERROR: database unavailable (simulated)');
        if (h.failInserts && /^\s*INSERT/i.test(sql)) throw new Error('D1_ERROR: insert failed (simulated)');
        if (h.transientInserts > 0 && /^\s*INSERT/i.test(sql)) { h.transientInserts--; throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long. (simulated)'); }
      };
      const stmt = {
        bind(...args: unknown[]) { params = args; return stmt; },
        async run() { guard(); const r = sqlite.prepare(sql).run(...(params as never[])); return { success: true, meta: { changes: Number(r.changes), ...(h.sizeAfter === undefined ? {} : { size_after: h.sizeAfter }) } }; },
        async first<T>() { guard(); return (sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null; },
        async all<T>() { guard(); return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] }; },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return h;
}

/** A head store (the Durable Object's storage), in memory. */
export function memoryHeadStore() {
  let head: { seq: number; entryHash: string; timestamp: string } | undefined;
  let flag: { at: string; error: string } | null = null;
  return {
    get: async () => head, put: async (x: typeof head) => { head = x; }, peek: () => head, set: (x: typeof head) => { head = x; },
    getAnchorError: async () => flag, putAnchorError: async (f: typeof flag) => { flag = f; }, flag: () => flag,
  };
}

/** A Durable Object's storage, in memory (get / put / delete), for driving `AuditChainDO` itself. */
export function memoryDoState() {
  const m = new Map<string, unknown>();
  return { storage: { get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => { m.set(k, v); }, delete: async (k: string) => m.delete(k) } } as never;
}
