// Ring 0 spec 472 step 2. The Library page's own server code, for a person whose account is not deployed: the same two
// records a deployed person's Library is made of, through the person's agent, with nothing kept at this Home.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { onRequestGet, onRequestPost } from './library';

const me = '0x' + '1'.repeat(40), other = '0x' + '2'.repeat(40), session = '0x' + 'a'.repeat(64);
const home = 'https://home.test', runtime = 'https://runtime.invalid', url = home + '/connect/library';

function setup(o: { enabled?: boolean } = {}) {
  const records = new Map<string, { rev: number; data: unknown; gone?: boolean }>();
  const kv = new Map<string, string>();
  const state = { enabled: o.enabled ?? true, down: false, calls: [] as string[] };
  const env = {
    ALLOWED_ISSUER_HOSTS: 'home.test', A2A_CUSTODY_URL: runtime,
    AUTH_CODES: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); }, delete: async (k: string) => { kv.delete(k); } },
  } as never;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init), h = r.headers, [, , agent, op] = new URL(r.url).pathname.split('/');
    state.calls.push(op!);
    // What the person's agent requires of this transport.
    if (!r.url.startsWith(runtime + '/interactions/') || h.get('origin') !== home || h.get('x-home-private') !== 'reserved-v1' ||
        h.get('x-home-agent') !== agent || h.get('cookie') !== `__Host-ap-private=${me}.${session}` || h.has('authorization') || agent !== me)
      return Response.json({ ok: false }, { status: 403 });
    if (state.down) return Response.json({ ok: false }, { status: 403 });
    const body = await r.json() as { recordType: string; revision: number; record: unknown };
    if (!state.enabled) return Response.json({ ok: false }, { status: 403 });
    const row = records.get(body.recordType), live = row && !row.gone;
    if (op === 'record.get') return Response.json(live ? { ok: true, revision: row.rev + 1, record: row.data } : { ok: true, revision: 0, record: null });
    if (body.revision !== (live ? row.rev + 1 : 0)) return Response.json({ ok: false, conflict: true });
    const rev = row ? row.rev + 1 : 0;
    records.set(body.recordType, { rev, data: body.record, gone: body.record === null });
    return Response.json({ ok: true, revision: rev + 1 });
  });
  const headers = (agent = me, extra: Record<string, string> = {}) => ({ 'x-home-private': 'reserved-v1', 'x-home-agent': agent,
    cookie: `__Host-ap-private=${me}.${session}`, origin: home, 'content-type': 'application/json', ...extra });
  const list = async (q = '', h = headers()) => {
    const res = await onRequestGet({ env, request: new Request(url + q, { headers: h }) } as never);
    return { status: res.status, body: await res.json() as any };
  };
  const post = async (body: object, h = headers()) => {
    const res = await onRequestPost({ env, request: new Request(url, { method: 'POST', headers: h, body: JSON.stringify(body) }) } as never);
    return { status: res.status, body: await res.json() as any };
  };
  return { records, kv, state, list, post, headers };
}
afterEach(() => { vi.unstubAllGlobals(); });
const text = (s: string) => Buffer.from(s).toString('base64');

describe('/connect/library before the account is deployed', () => {
  it('saves, lists, opens, edits and removes the person’s own documents in their vault, and keeps no copy here', async () => {
    const f = setup();
    expect(await f.list()).toMatchObject({ status: 200, body: { owner: me, ownerKind: 'person', source: 'vault', artifacts: [] } });
    expect(f.state.calls).toEqual(['record.get']);
    f.state.calls.length = 0;
    const saved = await f.post({ action: 'save', artifact: { name: 'Friday.md', folder: 'notes', kind: 'document', source: 'blob', contentType: 'text/markdown', bytesB64: text('Plan the week') } });
    expect(saved).toMatchObject({ status: 200, body: { ok: true, vault: 'landed' } });
    const id = saved.body.artifact.id;
    // A new document: the index read, the document written, the index written.
    expect(f.state.calls).toEqual(['record.get', 'record.put', 'record.put']);
    // The form a deployed person's Library and their agent read: an index, and the bytes on the document's own record.
    expect([...f.records.keys()].sort()).toEqual([`content.artifact.${id}`, 'content.catalog']);
    expect(JSON.stringify(f.records.get('content.catalog')!.data)).not.toContain(text('Plan the week'));
    expect(f.records.get(`content.artifact.${id}`)!.data).toMatchObject({ id, name: 'Friday.md', bytesB64: text('Plan the week') });
    expect(f.kv.size).toBe(0);
    const listed = await f.list();
    expect(listed.body.artifacts).toMatchObject([{ id, name: 'Friday.md', folder: 'notes' }]);
    expect(listed.body.artifacts[0].bytesB64).toBeUndefined();
    expect((await f.list('?name=Friday.md&folder=notes')).body.artifacts[0].bytesB64).toBe(text('Plan the week'));
    expect(await f.post({ action: 'save', artifact: { id, name: 'Friday.md', folder: 'notes', kind: 'document', source: 'blob', contentType: 'text/markdown', bytesB64: text('Plan two weeks') } }))
      .toMatchObject({ status: 200 });
    expect((await f.list('?name=Friday.md')).body.artifacts[0].bytesB64).toBe(text('Plan two weeks'));
    expect(await f.post({ action: 'delete', id })).toMatchObject({ status: 200, body: { ok: true, count: 0 } });
    expect(f.records.get(`content.artifact.${id}`)!.gone).toBe(true);
    expect((await f.list()).body.artifacts).toEqual([]);
    expect(f.kv.size).toBe(0);
  });

  it('refuses what needs the account, and says so', async () => {
    const f = setup();
    for (const action of ['grant', 'publish', 'visibility', 'open', 'sync', 'request-access', 'discuss', 'revoke'])
      expect(await f.post({ action, id: 'x' })).toMatchObject({ status: 409, body: { code: 'needs_deployed_account' } });
    expect(await f.post({ action: 'save', org: other, artifact: { name: 'a.md' } })).toMatchObject({ status: 403 });
    expect(await f.list('?org=' + other)).toMatchObject({ status: 403 });
    expect(f.records.size).toBe(0);
  });

  it('is nobody without the one session of this Home, its permission, or the page’s own request', async () => {
    const f = setup();
    for (const h of [
      f.headers(other), f.headers(me, { origin: 'https://evil.test' }), f.headers(me, { 'sec-fetch-site': 'cross-site' }),
      f.headers(me, { 'x-home-private': 'other' }), f.headers(me, { cookie: '' }),
      f.headers(me, { cookie: `__Host-ap-private=${me}.${session}; __Host-ap-private=${other}.${session}` }),
      f.headers(me, { cookie: `__Host-ap-private=${other}.${session}` }),
    ]) {
      expect((await f.list('', h)).status).toBe(401);
      expect((await f.post({ action: 'save', artifact: { name: 'a.md', bytesB64: text('x') } }, h)).status).toBe(401);
    }
    const off = setup({ enabled: false });
    expect((await off.list()).status).toBe(401);
    expect(off.state.calls).toEqual(['record.get']);
    expect(f.records.size + off.records.size).toBe(0);
  });

  it('never reports a save the vault did not take', async () => {
    const f = setup();
    const a = { name: 'a.md', folder: '', kind: 'document', source: 'blob', contentType: 'text/markdown', bytesB64: text('one') };
    expect((await f.post({ action: 'save', artifact: a })).status).toBe(200);
    // Another device changed the index between this page's read and its write.
    const fetchNow = globalThis.fetch;
    let bumped = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (!bumped && r.url.endsWith('/record.put') && (await r.clone().json()).recordType === 'content.catalog') {
        bumped = true;
        const row = f.records.get('content.catalog')!;
        f.records.set('content.catalog', { rev: row.rev + 1, data: row.data });
      }
      return fetchNow(r);
    });
    const second = await f.post({ action: "save", artifact: { ...a, name: "b.md" } });
    expect(second).toMatchObject({ status: 409, body: { resource: 'content.catalog' } });
    expect((f.records.get('content.catalog')!.data as unknown[]).length).toBe(1);
    // The document written ahead of that index was put back: nothing is in the vault that the list does not name.
    const live = [...f.records].filter(([k, v]) => k.startsWith('content.artifact.') && !v.gone);
    expect(live.length).toBe(1);
    // An edit that loses the same race leaves the earlier text.
    bumped = false;
    const id = (f.records.get('content.catalog')!.data as { id: string }[])[0]!.id;
    expect((await f.post({ action: 'save', artifact: { ...a, id, bytesB64: text('two') } })).status).toBe(409);
    expect(f.records.get(`content.artifact.${id}`)!.data).toMatchObject({ bytesB64: text('one') });
  });

  it('says a file is too large, with the limit, and removes contents before the list', async () => {
    const f = setup();
    const big = await f.post({ action: 'save', artifact: { name: 'big.bin', folder: '', kind: 'document', source: 'blob', contentType: 'application/octet-stream', bytesB64: 'A'.repeat(320_000) } });
    expect(big).toMatchObject({ status: 413, body: { error: expect.stringContaining('too large') } });
    expect([...f.records.values()].filter(v => !v.gone)).toEqual([]);
    const saved = await f.post({ action: 'save', artifact: { name: 'a.md', folder: '', kind: 'document', source: 'blob', contentType: 'text/markdown', bytesB64: text('one') } });
    const id = saved.body.artifact.id;
    // The vault stops answering part way through a removal: the document is still listed, and removing again finishes.
    const fetchNow = globalThis.fetch;
    let fail = true;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (fail && r.url.endsWith('/record.put') && (await r.clone().json()).recordType === 'content.catalog') return Response.json({ ok: false }, { status: 403 });
      return fetchNow(r);
    });
    expect((await f.post({ action: 'delete', id })).status).toBe(503);
    expect((await f.list()).body.artifacts).toMatchObject([{ id }]);
    fail = false;
    expect(await f.post({ action: 'delete', id })).toMatchObject({ status: 200, body: { count: 0 } });
    expect(f.records.get(`content.artifact.${id}`)!.gone).toBe(true);
  });
});
