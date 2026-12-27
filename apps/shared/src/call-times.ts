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

/** Run one request and log where its time went. */
export async function logCallTimes<T>(event: string, route: string, run: () => Promise<T>): Promise<T> {
  watchFetch();
  const at = { from: Date.now(), calls: [] as Call[] };
  try { return await running.run(at, run); }
  finally { console.log(JSON.stringify({ event, route, ms: Date.now() - at.from, calls: at.calls })); }
}
