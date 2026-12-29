import type { KVNamespace } from '../../server/_lib/server-broker';

// Use only D1's primary. Every conditional write (including consuming a code) is
// one SQLite statement. Never split a check and a change across requests.
type Param = string | number | null;
interface Statement {
  bind(...args: Param[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface BrokerDB {
  prepare(sql: string): Statement;
  batch(queries: Statement[]): Promise<unknown>;
}
const live = '(expires IS NULL OR expires > unixepoch())';
function ttl(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw Error('Invalid broker expiry');
  return value;
}

export function d1Broker(db: BrokerDB): Required<KVNamespace> {
  if (!db) throw Error('Missing HOME_AUTH binding');
  const sql = (query: string, ...params: Param[]) => db.prepare(query).bind(...params);
  const value = async (query: Statement) => (await query.first<{ v: string }>())?.v ?? null;
  return {
    get: k => value(sql(`SELECT v FROM broker WHERE k=? AND ${live}`, k)),
    take: k => value(sql(`DELETE FROM broker WHERE k=? AND ${live} RETURNING v`, k)),
    async delete(k) { await sql('DELETE FROM broker WHERE k=?', k).run(); },
    async put(k, v, opts) {
      const seconds = opts?.expirationTtl === undefined ? null : ttl(opts.expirationTtl);
      const guard = opts?.onlyIfGreater
        ? `WHERE NOT ${live} OR CAST(excluded.v AS INTEGER) > CAST(broker.v AS INTEGER)` : '';
      await db.batch([
        db.prepare('DELETE FROM broker WHERE k IN (SELECT k FROM broker WHERE expires <= unixepoch() LIMIT 64)'),
        sql(`INSERT INTO broker VALUES (?, ?, unixepoch()+?)
             ON CONFLICT(k) DO UPDATE SET v=excluded.v, expires=excluded.expires ${guard}`, k, v, seconds),
      ]);
    },
    async createIfAbsent(k, v) {
      return !!await sql('INSERT INTO broker VALUES (?,?,NULL) ON CONFLICT(k) DO NOTHING RETURNING 1 AS changed', k, v).first();
    },
    async compareAndSet(k, expected, replacement) {
      const match = `WHERE k=? AND v=? AND ${live} RETURNING 1 AS changed`;
      const query = replacement === null ? sql('DELETE FROM broker '+match, k, expected)
        : sql('UPDATE broker SET v=? '+match, replacement, k, expected);
      return !!await query.first();
    },
    async ttl(k) {
      const row = await sql(`SELECT expires-unixepoch() AS remaining FROM broker
        WHERE k=? AND expires>unixepoch()`, k).first<{ remaining: number }>();
      return row?.remaining ?? null;
    },
    async incr(k, seconds) {
      const result = await sql(`INSERT INTO broker VALUES (?, '1', unixepoch()+?)
        ON CONFLICT(k) DO UPDATE SET
        v=CASE WHEN ${live} THEN CAST(v AS INTEGER)+1 ELSE 1 END,
        expires=CASE WHEN expires>unixepoch() THEN expires ELSE excluded.expires END
        RETURNING v`, k, ttl(seconds)).first<{ v: string }>();
      if (!result) throw Error('Missing broker counter');
      return Number(result.v);
    },
    async list({ prefix = '', cursor = '' } = {}) {
      const { results } = await sql(`SELECT k AS name FROM broker
        WHERE k>=? AND k>? AND substr(k,1,length(?))=? AND ${live}
        ORDER BY k LIMIT 101`, prefix, cursor, prefix, prefix).all<{ name: string }>();
      const keys = results.slice(0, 100);
      return { keys, list_complete: keys.length === results.length, cursor: results.length > 100 ? keys[99].name : '' };
    },
  };
}
