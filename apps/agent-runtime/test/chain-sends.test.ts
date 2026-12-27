import { describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
import { CHAIN_READY, CHAIN_SENDS, chainSendsObject, withChainSends } from '../src/chain-sends.js';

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
  it('wakes every object beside the chain when someone is about to need one, and runs no route (L45)', async () => {
    const s = site(), kept: Promise<unknown>[] = [];
    const answer = await s.serve(new Request('https://a2a.example' + CHAIN_READY, { method: 'POST', body: 'x', headers: { authorization: 'Bearer s' } }),
      s.env, { waitUntil: (p: Promise<unknown>) => kept.push(p) } as never);
    expect([answer.status, await answer.text()]).toEqual([204, '']);
    await Promise.all(kept);
    expect(s.asked.map((a) => a.name)).toEqual([0, 1, 2, 3].map((n) => `chain-sends-${n}@wnam`));
    expect(s.ran).toEqual([]);
    const ready = vi.fn(async () => { throw new Error('keys unavailable'); });
    const Woken = chainSendsObject<object>(async () => new Response('ran'), ready) as never as new (c: unknown, e: unknown) => { fetch(r: Request): Promise<Response> };
    expect((await new Woken({}, s.env).fetch(post(CHAIN_READY))).status).toBe(204);
    expect(ready).toHaveBeenCalledWith(s.env);
    const none = site('');
    expect((await none.serve(post(CHAIN_READY), none.env, ctx)).status).toBe(204);
    expect(none.asked).toEqual([]);
  });
  it('says where the time went by name only', async () => {
    const real = globalThis.fetch, lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((l: string) => { lines.push(l); });
    globalThis.fetch = (async () => new Response('{}')) as typeof fetch;
    try {
      const Near = chainSendsObject<object>(async () => {
        await Promise.all([
          fetch('https://rpc.example/secret-path', { method: 'POST', body: '{"jsonrpc":"2.0","method":"eth_getCode","params":["0xabc"]}' }),
          fetch('https://kms.example/v1/keys/k1/sign', { method: 'POST', body: '{"digest":"0x12"}' }),
        ]);
        return new Response('ok');
      });
      const object = new (Near as never as new (c: unknown, e: unknown) => { fetch(r: Request): Promise<Response> })({ waitUntil() {} }, {});
      await object.fetch(post('/account/submit-call-userop'));
      await fetch('https://elsewhere.example/'); // outside a send: not reported
    } finally { globalThis.fetch = real; log.mockRestore(); }
    expect(lines).toHaveLength(1);
    const said = JSON.parse(lines[0]!);
    expect(said.route).toBe('/account/submit-call-userop');
    expect(said.calls.map((c: unknown[]) => c[0]).sort()).toEqual(['eth_getCode', 'kms.example/sign']);
    expect(lines[0]).not.toMatch(/secret|0xabc|0x12|\/v1/);
  });
  it('never sends twice: the object failing is the answer', async () => {
    const s = site();
    s.near.fail = true;
    await expect(Promise.resolve(s.serve(post('/account/submit-call-userop'), s.env, ctx))).rejects.toThrow('object unavailable');
    expect(s.ran).toEqual([]);
    const wrong = site('moon');
    expect(() => wrong.serve(post('/account/submit-call-userop'), wrong.env, ctx)).toThrow('CHAIN_SENDS_NEAR is not a location');
    const named = site('wnam:7,9');
    for (let i = 0; i < 12; i++) await named.serve(post('/account/submit-call-userop'), named.env, ctx);
    expect([...new Set(named.asked.map((a) => a.name))].sort()).toEqual(['chain-sends-7@wnam', 'chain-sends-9@wnam']);
    for (const bad of ['wnam:', 'wnam:1,1', 'wnam:1,x', ':1', 'wnam:1:2']) { const b = site(bad); expect(() => b.serve(post('/account/submit-call-userop'), b.env, ctx)).toThrow('is not a location'); }
  });
});
