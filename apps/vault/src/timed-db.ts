// Names and milliseconds of each trip to the vault's database. Never a value, a parameter or a row.
import { timeCall } from '@ap-home/shared/call-times';

const statementName = (sql: string) => {
  const m = /^\s*(insert|select|update|delete|with)\b[\s\S]*?\b(?:into|from|update)\s+["`]?([a-z_]+)/i.exec(sql) ?? /^\s*(update)\s+["`]?([a-z_]+)/i.exec(sql);
  return m ? `db ${m[1]!.toLowerCase()} ${m[2]!.toLowerCase()}` : 'db';
};
const NAMED = Symbol('statement'), INNER = Symbol('inner');
type Named = D1PreparedStatement & { [NAMED]?: string; [INNER]?: D1PreparedStatement };
const inner = (s: D1PreparedStatement) => (s as Named)[INNER] ?? s;

/** The same database, each trip timed. */
export function timedDb(db: D1Database): D1Database {
  const wrap = (stmt: D1PreparedStatement, name: string): D1PreparedStatement => new Proxy(stmt, {
    get(target, prop) {
      if (prop === NAMED) return name;
      if (prop === INNER) return target;
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'bind') return (...a: unknown[]) => wrap(target.bind(...a), name);
      return (...a: unknown[]) => timeCall(name, () => (value as (...x: unknown[]) => Promise<unknown>).apply(target, a));
    },
  });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql), statementName(sql));
      if (prop === 'batch') return (list: D1PreparedStatement[]) => timeCall(`batch[${list.map((s) => (s as Named)[NAMED] ?? 'db').join(', ')}]`, () => target.batch(list.map(inner)));
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...x: unknown[]) => unknown).bind(target) : value;
    },
  });
}
