import { describe, it, expect, vi } from 'vitest';

vi.mock('../_lib/person-bearer', () => ({
  personFromBearer: vi.fn(async (request: Request) => (request.headers.get('authorization') ? { person: '0x' + 'a'.repeat(40), token: 't', via: 'app' } : null)),
}));
import { handleGet } from './name-search';

const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), m }; };
const names = ['rich', 'richard', 'ryan'].map((label, i) => ({ label, agent: '0x' + String(i).repeat(40) }));
const reader = (calls = { n: 0 }) => ({ count: async () => names.length, page: async (o: number, l: number) => { calls.n++; return names.slice(o, o + l); } });
const ask = (q: string, env: unknown, deps: object, signedIn = true) =>
  handleGet({ request: new Request('https://home.example/connect/name-search?q=' + q, { headers: signedIn ? { authorization: 'Bearer t' } : {} }), env } as never, deps);

describe('/connect/name-search', () => {
  it('answers only a signed-in person', async () => {
    expect((await ask('rich', { AUTH_CODES: kv() }, { reader: reader() }, false)).status).toBe(401);
  });
  it('finds names by a few letters and keeps the list', async () => {
    const store = kv(), calls = { n: 0 };
    const first = await (await ask('ri', { AUTH_CODES: store }, { reader: reader(calls), now: () => 1000 })).json() as { names: Array<{ name: string }>; complete: boolean };
    expect(first.names.map((n) => n.name)).toEqual(['rich.me', 'richard.me']);
    expect(first.complete).toBe(true);
    await ask('ry', { AUTH_CODES: store }, { reader: reader(calls), now: () => 2000 });
    expect(calls.n).toBe(1);
  });
  it('returns nothing for one letter, without reading the chain', async () => {
    const calls = { n: 0 };
    expect(await (await ask('r', { AUTH_CODES: kv() }, { reader: reader(calls) })).json()).toEqual({ ok: true, names: [], complete: true });
    expect(calls.n).toBe(0);
  });
  it('says so when the naming service does not answer and nothing was kept', async () => {
    const down = { count: async () => { throw new Error('down'); }, page: async () => [] };
    expect((await ask('rich', { AUTH_CODES: kv() }, { reader: down })).status).toBe(503);
  });
});
