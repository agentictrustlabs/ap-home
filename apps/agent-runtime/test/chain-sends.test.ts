import { describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
import { CHAIN_SENDS, chainSendsObject, withChainSends } from '../src/chain-sends.js';

const post = (path: string) => new Request('https://a2a.example' + path, { method: 'POST', body: '{"session":"s"}', headers: { 'x-from': 'home' } });
const ctx = { waitUntil() {} } as never;

function site(region: string | undefined = 'wnam') {
  const ran: string[] = [], asked: Array<{ name: string; hint?: string }> = [];
  const waited: Promise<unknown>[] = [];
  const handler = async (request: Request, env: object, c: ExecutionContext) => {
    ran.push(new URL(request.url).pathname);
    c.waitUntil(Promise.resolve());
    return Response.json({ env: (env as { TAG: string }).TAG, body: await request.text(), from: request.headers.get('x-from') });
  };
  const env: Record<string, unknown> = { TAG: 'bindings', ...(region ? { CHAIN_SENDS_NEAR: region } : {}) };
  const Near = chainSendsObject<object>(handler);
  const object = new (Near as never as new (c: unknown, e: unknown) => { fetch(r: Request): Promise<Response> })({ waitUntil: (p: Promise<unknown>) => waited.push(p) }, env);
  const near = { fail: false };
  env.CHAIN_SENDS = {
    idFromName: (name: string) => name,
    get: (name: string, o: { locationHint?: string }) => ({ fetch: async (r: Request) => {
      asked.push({ name, ...(o.locationHint ? { hint: o.locationHint } : {}) });
      if (near.fail) throw new Error('object unavailable');
      return object.fetch(r);
    } }),
  };
  return { env, ran, asked, waited, near, object, serve: withChainSends<object>(handler) };
}

describe('the chain-writing routes run beside the chain (spec 466 L35)', () => {
  it('sends the whole request once, with the same bindings', async () => {
    const s = site();
    for (const path of CHAIN_SENDS) {
      const answer = await (await s.serve(post(path), s.env, ctx)).json();
      expect(answer).toEqual({ env: 'bindings', body: '{"session":"s"}', from: 'home' });
    }
    expect(s.ran).toEqual([...CHAIN_SENDS]);
    expect(s.asked).toHaveLength(CHAIN_SENDS.size);
    expect(s.waited).toHaveLength(CHAIN_SENDS.size);
    for (const a of s.asked) { expect(a.hint).toBe('wnam'); expect(a.name).toMatch(/^chain-sends-[0-3]@wnam$/); }
  });
  it('leaves every other route, and an estate that placed nothing, in the Worker', async () => {
    const s = site();
    await s.serve(post('/custody/oidc/sign'), s.env, ctx);
    await s.serve(new Request('https://a2a.example/account/build-call-userop'), s.env, ctx);
    expect(s.asked).toEqual([]);
    const none = site('');
    await none.serve(post('/account/submit-call-userop'), none.env, ctx);
    expect(none.asked).toEqual([]);
    expect((await s.object.fetch(post('/custody/oidc/sign'))).status).toBe(404);
  });
  it('never sends twice: the object failing is the answer', async () => {
    const s = site();
    s.near.fail = true;
    await expect(Promise.resolve(s.serve(post('/account/submit-call-userop'), s.env, ctx))).rejects.toThrow('object unavailable');
    expect(s.ran).toEqual([]);
    const wrong = site('moon');
    expect(() => wrong.serve(post('/account/submit-call-userop'), wrong.env, ctx)).toThrow('chain_sends_region');
  });
});
