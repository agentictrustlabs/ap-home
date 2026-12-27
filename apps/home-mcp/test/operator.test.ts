// Spec 397 §11.1 / §11.4 — a registration gets scope act only for the people who allowed it, each in her own Home session; the
// connection-key client is curated; the key pages carry the PKCE state in a cookie and never the key.
import { describe, it, expect } from 'vitest';
import { Store, type ClientRow } from '../src/store.js';
import { clientMayAct } from '../src/act.js';
import { KEY_CLIENT_ID, clientView, ensureKeyClient, keyCookie, keyDonePage, keyStartPage, listClients, personFromHomeSession, readKeyCookie, setClientAct } from '../src/operator.js';

function memStore(): Store {
  const clients = new Map<string, ClientRow>();
  const stub = { fetch: async (req: Request) => {
    const { op, key, row } = (await req.json()) as { op: string; key?: string; row?: ClientRow };
    switch (op) {
      case 'client.put': clients.set(key!, row!); return Response.json({ ok: true });
      case 'client.get': return Response.json({ ok: true, row: clients.get(key!) ?? null });
      case 'client.list': return Response.json({ ok: true, rows: [...clients.values()] });
      default: return Response.json({ ok: true, row: null });
    }
  } } as unknown as DurableObjectStub;
  return new Store(stub);
}

const ALICE = '0xa11ce00000000000000000000000000000000001';
const BOB = '0xb0b0000000000000000000000000000000000002';
const HOME = 'https://home.example';

/** A stand-in for the Home's `/me/profile`: each session names one person; anything else is refused as the Home would. */
function homeMe(sessions: Record<string, string>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    if (String(input) !== `${HOME}/me/profile`) return new Response('{}', { status: 404 });
    const tok = String(new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    const agent = sessions[tok];
    return agent ? Response.json({ profile: { agent: `eip155:34348:${agent}` } }) : Response.json({ error: 'invalid AgentSession: bad signature' }, { status: 401 });
  }) as typeof fetch;
  return { fetch: f, calls };
}

describe('a person allows a registration for scope act — for herself, by her own Home session', () => {
  const home = homeMe({ 'alice-session': ALICE, 'bob-session': BOB });
  it('her session names her through the Home; no session, or one the Home refuses, names nobody', async () => {
    expect(await personFromHomeSession(HOME, 'Bearer alice-session', home.fetch)).toEqual({ ok: true, agent: ALICE });
    expect(await personFromHomeSession(HOME, undefined, home.fetch)).toMatchObject({ ok: false, status: 401 });
    expect(await personFromHomeSession(HOME, 'Bearer ', home.fetch)).toMatchObject({ ok: false, status: 401 });
    expect(await personFromHomeSession(HOME, 'Bearer forged', home.fetch)).toMatchObject({ ok: false, status: 401 });
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await personFromHomeSession(HOME, 'Bearer alice-session', down)).toMatchObject({ ok: false, status: 502 });
    expect(home.calls.every((u) => u === `${HOME}/me/profile`)).toBe(true);
  });
  it('allowed for herself: alice allows muse-1 and may request act through it; nobody else is allowed by her', async () => {
    const s = memStore();
    await s.putClient({ client_id: 'muse-1', client_name: 'Muse custom connector', client_secret_hash: 'HASH', redirect_uris: ['https://muse.example/cb'], token_endpoint_auth_method: 'none', created_at: 1 });
    await s.putClient({ client_id: 'claude-1', client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none', created_at: 2 });
    const before = await listClients(s, ALICE);
    expect(before.map((c) => c.client_id)).toEqual(['claude-1', 'muse-1']);
    expect(JSON.stringify(before)).not.toContain('HASH');
    expect(before.every((c) => c.act === false)).toBe(true);
    expect(await setClientAct(s, 'nope', ALICE, true)).toMatchObject({ ok: false });
    expect(await setClientAct(s, 'muse-1', ALICE, true)).toMatchObject({ ok: true, client: { client_id: 'muse-1', act: true } });
    const row = (await s.getClient('muse-1'))!;
    expect(clientMayAct({}, row, ALICE)).toBe(true);
    expect(clientMayAct({}, row)).toBe(true); // at /oauth/authorize: someone allowed it; the callback checks it is her
    expect(clientMayAct({}, (await s.getClient('claude-1'))!)).toBe(false); // nobody allowed Claude's registration
    // idempotent, and her view never shows who else allowed it
    await setClientAct(s, 'muse-1', ALICE, true);
    expect((await s.getClient('muse-1'))!.act_by).toEqual([ALICE]);
  });
  it('another person refused: bob\'s allowance does not let alice act, and alice\'s view does not show bob', async () => {
    const s = memStore();
    await s.putClient({ client_id: 'muse-2', redirect_uris: ['https://muse.example/cb'], token_endpoint_auth_method: 'none', created_at: 1 });
    await setClientAct(s, 'muse-2', BOB, true);
    const row = (await s.getClient('muse-2'))!;
    expect(clientMayAct({}, row, BOB)).toBe(true);
    expect(clientMayAct({}, row, ALICE)).toBe(false);
    const aliceView = await listClients(s, ALICE);
    expect(aliceView[0]).toMatchObject({ client_id: 'muse-2', act: false });
    expect(JSON.stringify(aliceView)).not.toContain(BOB);
    // she takes hers back; his stays
    await setClientAct(s, 'muse-2', ALICE, true);
    await setClientAct(s, 'muse-2', ALICE, false);
    expect((await s.getClient('muse-2'))!.act_by).toEqual([BOB]);
  });
  it('no session refused: without a Home session nobody is named, so nothing can be allowed', async () => {
    const who = await personFromHomeSession(HOME, undefined, home.fetch);
    expect(who.ok).toBe(false);
    // and the retired operator flag on a row allows nobody (only this Worker's own key client is curated)
    expect(clientMayAct({}, { client_id: 'legacy', redirect_uris: ['https://x.example/cb'], act: true }, ALICE)).toBe(false);
  });
  it('the Worker\'s own key client is not set per person', async () => {
    const s = memStore();
    await ensureKeyClient(s, 'https://home-mcp.example');
    expect(await setClientAct(s, KEY_CLIENT_ID, ALICE, false)).toMatchObject({ ok: false });
  });
  it('the key client is curated: public, act-allowed, redirecting to its own done page; idempotent', async () => {
    const s = memStore();
    const a = await ensureKeyClient(s, 'https://home-mcp.example');
    expect(a).toMatchObject({ client_id: KEY_CLIENT_ID, act: true, token_endpoint_auth_method: 'none', redirect_uris: ['https://home-mcp.example/connect/key/done'] });
    const b = await ensureKeyClient(s, 'https://home-mcp.example');
    expect(b.created_at).toBe(a.created_at);
    expect(clientView(b, ALICE).act).toBe(true);
    expect(clientMayAct({}, b, BOB)).toBe(true);
  });
  it('the cookie carries state and verifier, HttpOnly on the key path; the pages never embed the verifier', () => {
    const c = keyCookie('st.verif', 600);
    expect(c).toMatch(/^hm_key=st\.verif; Path=\/connect\/key; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    expect(readKeyCookie(`a=b; ${c.split(';')[0]}`)).toEqual({ state: 'st', codeVerifier: 'verif' });
    expect(readKeyCookie('a=b')).toBeNull();
    const start = keyStartPage('https://home-mcp.example', 'https://home.example');
    expect(start).toContain('/connect/key/start');
    expect(start).toContain('value="ask act"');
    const done = keyDonePage('https://home-mcp.example', 'KEY123', 'ask act', 30 * 86_400);
    expect(done).toContain('KEY123');
    expect(done).toContain('30 days');
    expect(done).toContain('https://home-mcp.example/mcp');
    expect(done).not.toContain('verif');
  });
});
