// A D1 over node:sqlite with every migration applied — for route tests that run the Worker's real SQL.
import { readdirSync, readFileSync } from 'node:fs';

let DatabaseSync: (typeof import('node:sqlite'))['DatabaseSync'] | undefined;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* unavailable */ }
export const d1Available = !!DatabaseSync;

export function migratedD1(): { db: D1Database; sqlite: InstanceType<NonNullable<typeof DatabaseSync>> } {
  const sqlite = new DatabaseSync!(':memory:');
  const dir = new URL('../../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) { params = args; return stmt; },
        async run() { const r = sqlite.prepare(sql).run(...(params as never[])); return { success: true, meta: { changes: Number(r.changes) } }; },
        async first<T>() { return (sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null; },
        async all<T>() { return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] }; },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return { db, sqlite };
}
