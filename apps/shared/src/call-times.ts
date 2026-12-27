// WHERE A REQUEST'S TIME WENT (Ring 0 spec 466 L11, L38): the names of what it asked and how long each took, as one
// log line. A chain question is named by its method, a key service call by its last fixed word, anything else by its
// host, a database statement by its verb and table. Never an address, key id, parameter, token or body.
import { AsyncLocalStorage } from 'node:async_hooks';

type Call = [name: string, startedAt: number, ms: number];
const running = new AsyncLocalStorage<{ from: number; calls: Call[] }>();
let watched: typeof fetch | null = null;

export async function timeCall<T>(name: string, ask: () => Promise<T>): Promise<T> {
  const run = running.getStore();
  if (!run) return ask();
  const at = Date.now();
  try { return await ask(); } finally { run.calls.push([name, at - run.from, Date.now() - at]); }
}

const VERB = /^(?:public-key|resolve|sign|verify|generate|decrypt|encrypt|compute|mac|sign-mac|verify-mac)$/;
export function callName(input: RequestInfo | URL, init?: RequestInit): string {
  const asked = typeof init?.body === 'string' ? [...init.body.slice(0, 4096).matchAll(/"method":"([a-z]+_[A-Za-z0-9]+)"/g)].map((m) => m[1]) : [];
  if (asked.length) return asked.join('+');
  try {
    const url = new URL(input instanceof Request ? input.url : String(input)), last = url.pathname.split('/').pop() ?? '';
    return url.hostname + (VERB.test(last) ? `/${last}` : '');
  } catch { return 'unknown'; }
}

function watchFetch() {
  if (watched && globalThis.fetch === watched) return;
  const plain = globalThis.fetch;
  watched = ((input: RequestInfo | URL, init?: RequestInit) =>
    running.getStore() ? timeCall(callName(input, init), () => plain(input, init)) : plain(input, init)) as typeof fetch;
  globalThis.fetch = watched;
}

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

/** Run one request and log where its time went. */
export async function logCallTimes<T>(event: string, route: string, run: () => Promise<T>): Promise<T> {
  watchFetch();
  const at = { from: Date.now(), calls: [] as Call[] };
  try { return await running.run(at, run); }
  finally { console.log(JSON.stringify({ event, route, ms: Date.now() - at.from, calls: at.calls })); }
}
