// The runtime's audit store over a real SQLite (node:sqlite) shaped as D1 — the table is created by the code under test
// (`ensureAuditTable`), so the stored shape is the production one. Switches: the store is down, and `size_after`.
import { DatabaseSync } from 'node:sqlite';
import { AuditChainDO as AuditChainDOClass } from '../../src/audit-chain.js';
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

/** An env whose REQUIRED chained store is real: `OPS` over SQLite and `AUDIT_CHAIN` handing each request to one real
 *  `AuditChainDO` — what `chainedAuditSinkFor(env)` reaches in production. `d.down = true` takes the store down. */
export async function realChainEnv(d: SqliteD1 = sqliteD1()): Promise<{ d: SqliteD1; env: { OPS: D1Database; AUDIT_CHAIN: DurableObjectNamespace; A2A_INTERNAL_MARKER: string; ESTATE_ID: string }; actions: () => string[]; rows: () => Record<string, unknown>[] }> {
  const { AuditChainDO } = await import('../../src/audit-chain.js');
  const base = { OPS: d.db, ESTATE_ID: 'test', A2A_INTERNAL_MARKER: 'm'.repeat(40) };
  const obj = new AuditChainDO(memoryDoState(), base as never);
  const ns = { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init: RequestInit) => obj.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
  const rows = () => { try { return d.sqlite.prepare('SELECT * FROM audit_events ORDER BY chain_seq').all() as Record<string, unknown>[]; } catch { return []; } };
  return { d, env: { ...base, AUDIT_CHAIN: ns }, rows, actions: () => rows().map((r) => String(r.action)) };
}

/** `env` with a REAL required store bound (`OPS` + `AUDIT_CHAIN` over one real `AuditChainDO` sharing the env's marker):
 *  for tests of an object whose authority ops now record before they run (B6). `d` is the store, for reading rows. */
export function withRealAudit<T extends object>(env: T, d: SqliteD1 = sqliteD1()): T & { OPS: D1Database; AUDIT_CHAIN: DurableObjectNamespace; A2A_INTERNAL_MARKER: string } {
  const marker = String((env as { A2A_INTERNAL_MARKER?: unknown }).A2A_INTERNAL_MARKER ?? 'm'.repeat(40));
  let obj: InstanceType<typeof AuditChainDOClass> | null = null;
  const ns = { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init: RequestInit) => (obj ??= new AuditChainDOClass(memoryDoState(), { OPS: d.db, ESTATE_ID: 'test', A2A_INTERNAL_MARKER: marker } as never)).fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
  return { ...env, OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: marker };
}
