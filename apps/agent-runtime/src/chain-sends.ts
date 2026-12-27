// Ring 0 spec 466 L35. A route that writes to the chain asks it many short questions, one after another: nonce, code,
// gas, block, paymaster, hash, submit, receipt. From a Worker near the person each crosses the continent. So the WHOLE
// route runs in an object placed beside the chain: one crossing, and the questions are local to it.
//
// Nothing is decided here. The request is the one that came, every check of the route is the route's own and runs where
// the route runs, with the same bindings. The object keeps nothing. Where the estate has not placed it, the route runs
// in the Worker as before; where it has, its failure is the route's failure, never a reason to run the route again.
import { DurableObject } from 'cloudflare:workers';
import { logCallTimes } from '@ap-home/shared/call-times';
import { nearObjects, whereAmI } from '@ap-home/shared/near-objects';

export const CHAIN_SENDS: ReadonlySet<string> = new Set([
  '/account/build-call-userop', '/account/submit-call-userop', '/custody/oidc/bootstrap', '/custody/oidc/bootstrap-agent',
]);

export interface ChainSendsEnv { CHAIN_SENDS?: DurableObjectNamespace; CHAIN_SENDS_NEAR?: string }
type Handler<E> = (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;

const isSend = (request: Request) => request.method === 'POST' && CHAIN_SENDS.has(new URL(request.url).pathname);

/** The Worker's entry: a chain-writing route goes to the object beside the chain, everything else runs here. */
export function withChainSends<E extends object>(handler: Handler<E>): Handler<E> {
  return (request, env, ctx) => {
    const { CHAIN_SENDS: objects, CHAIN_SENDS_NEAR: region } = env as ChainSendsEnv;
    if (!objects || !region || !isSend(request)) return handler(request, env, ctx);
    const { hint, numbers } = nearObjects(region, 'CHAIN_SENDS_NEAR');
    const n = numbers[crypto.getRandomValues(new Uint32Array(1))[0]! % numbers.length]!;
    const id = objects.idFromName(`chain-sends-${n}@${hint}`);
    return objects.get(id, { locationHint: hint as DurableObjectLocationHint }).fetch(request);
  };
}

/** The object: the same handler, the same bindings. It serves only the listed routes. */
export function chainSendsObject<E extends object>(handler: Handler<E>): new (ctx: DurableObjectState, env: E) => DurableObject<E> {
  return class ChainSends extends DurableObject<E> {
    where() { return whereAmI(); }
    override async fetch(request: Request): Promise<Response> {
      if (!isSend(request)) return new Response(null, { status: 404 });
      const ctx = { waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p), passThroughOnException() {}, props: {} };
      return logCallTimes('chain-send', new URL(request.url).pathname, async () => handler(request, this.env, ctx as unknown as ExecutionContext));
    }
  };
}
