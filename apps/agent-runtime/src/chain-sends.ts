// Ring 0 spec 466 L35. A route that writes to the chain asks it many short questions, one after another: nonce, code,
// gas, block, paymaster, hash, submit, receipt. From a Worker near the person each crosses the continent. So the WHOLE
// route runs in an object placed beside the chain: one crossing, and the questions are local to it.
//
// Nothing is decided here. The request is the one that came, every check of the route is the route's own and runs where
// the route runs, with the same bindings. The object keeps nothing. Where the estate has not placed it, the route runs
// in the Worker as before; where it has, its failure is the route's failure, never a reason to run the route again.
import { AsyncLocalStorage } from 'node:async_hooks';
import { DurableObject } from 'cloudflare:workers';

export const CHAIN_SENDS: ReadonlySet<string> = new Set([
  '/account/build-call-userop', '/account/submit-call-userop', '/custody/oidc/bootstrap', '/custody/oidc/bootstrap-agent',
]);
const OBJECTS = 4;
const REGIONS: ReadonlySet<string> = new Set(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);

export interface ChainSendsEnv { CHAIN_SENDS?: DurableObjectNamespace; CHAIN_SENDS_NEAR?: string }
type Handler<E> = (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;

const isSend = (request: Request) => request.method === 'POST' && CHAIN_SENDS.has(new URL(request.url).pathname);

/** The Worker's entry: a chain-writing route goes to the object beside the chain, everything else runs here. */
export function withChainSends<E extends object>(handler: Handler<E>): Handler<E> {
  return (request, env, ctx) => {
    const { CHAIN_SENDS: objects, CHAIN_SENDS_NEAR: region } = env as ChainSendsEnv;
    if (!objects || !region || !isSend(request)) return handler(request, env, ctx);
    if (!REGIONS.has(region)) throw new Error('chain_sends_region');
    const n = crypto.getRandomValues(new Uint32Array(1))[0]! % OBJECTS;
    const id = objects.idFromName(`chain-sends-${n}@${region}`);
    return objects.get(id, { locationHint: region as DurableObjectLocationHint }).fetch(request);
  };
}

// L11: a send says where its time went, as the names of what it asked and how long each took. A chain question is named
// by its method, anything else by its host. No address, parameter, path, token or body.
type Call = [name: string, startedAt: number, ms: number];
const sending = new AsyncLocalStorage<{ from: number; calls: Call[] }>();
let watched: typeof fetch | null = null;
const callName = (input: RequestInfo | URL, init?: RequestInit) => {
  const asked = typeof init?.body === 'string' ? [...init.body.slice(0, 4096).matchAll(/"method":"([a-z]+_[A-Za-z0-9]+)"/g)].map((m) => m[1]) : [];
  if (asked.length) return asked.join('+');
  try { return new URL(input instanceof Request ? input.url : String(input)).hostname; } catch { return 'unknown'; }
};
function watchFetch() {
  if (watched && globalThis.fetch === watched) return;
  const plain = globalThis.fetch;
  watched = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const send = sending.getStore();
    if (!send) return plain(input, init);
    const at = Date.now();
    try { return await plain(input, init); } finally { send.calls.push([callName(input, init), at - send.from, Date.now() - at]); }
  }) as typeof fetch;
  globalThis.fetch = watched;
}

/** The object: the same handler, the same bindings. It serves only the listed routes. */
export function chainSendsObject<E extends object>(handler: Handler<E>): new (ctx: DurableObjectState, env: E) => DurableObject<E> {
  return class ChainSends extends DurableObject<E> {
    override async fetch(request: Request): Promise<Response> {
      if (!isSend(request)) return new Response(null, { status: 404 });
      const ctx = { waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p), passThroughOnException() {}, props: {} };
      watchFetch();
      const send = { from: Date.now(), calls: [] as Call[] };
      try { return await sending.run(send, async () => handler(request, this.env, ctx as unknown as ExecutionContext)); }
      finally { console.log(JSON.stringify({ event: 'chain-send', route: new URL(request.url).pathname, ms: Date.now() - send.from, calls: send.calls })); }
    }
  };
}
