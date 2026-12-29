// The service authenticates people. This suite checks the browser boundary,
// including a configured service that throws or returns unexpected data.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrivateAgentLogin } from '@ap-home/shared/private-agent';
import { CHAIN_ID as chainId } from '../../src/lib/chain';
import type { Env } from '../_lib/server-broker';
import { openPrivateAgent, privateAgentAction, reservedAgentBarrier } from '../_lib/private-agent';
import { GET, POST } from '../../app/connect/private-agent/route';

const makeEnv = vi.hoisted(() => vi.fn());
vi.mock('../../app/_lib/env', () => ({ makeEnv }));

const host = 'home.example.test', iss = 'https://' + host, aud = 'this-home';
const now = 1800000000;
const hex = (byte: string, length: number) => ('0x' + byte.repeat(length)) as `0x${string}`;
const agent = hex('ab', 20), delegate = hex('cd', 20), grant = hex('ef', 32), session = hex('12', 32);
const login: PrivateAgentLogin = { agent, iss, aud, chainId, proof: {
  kind: 'email', hash: '76'.repeat(32), nonce: hex('98', 32), rotation: 0,
} };
const opened = { method: 'email', agent, session, expires: now + 900 };
const record = { grant, delegate, expires: now + 500 };
const summary = { action: 'summary', method: 'email', agent, chainId, expires: opened.expires, grants: [record] };
const approve = { action: 'delegate', delegate, displayName: 'Maya', confirm: true };
const read = { action: 'read', owner: delegate, grant };
const withdraw = { action: 'withdraw', grant };
const cookie = '__Host-ap-private=' + agent + '.' + session;
const flags = '; Path=/; Secure; HttpOnly; SameSite=Strict';
const path = '/connect/private-agent';

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now * 1000); });
afterEach(() => { vi.restoreAllMocks(); makeEnv.mockReset(); });

function fixture() {
  const gate = {
    open: vi.fn(async (): Promise<unknown> => opened),
    state: vi.fn(async (): Promise<unknown> => 'reserved'),
    act: vi.fn(async (): Promise<unknown> => summary),
  };
  const env = { DEMO_SSO_AUD: aud, ALLOWED_ISSUER_HOSTS: host, PRIVATE_AGENT_GATE: gate } as unknown as Env;
  makeEnv.mockReturnValue(env);
  function ctx(body: object | string = { action: 'summary' }, url = iss + path, method = 'POST') {
    return { env, request: new Request(url, {
      method, headers: { origin: iss, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        'x-home-private': 'reserved-v1', cookie },
      ...(method === 'POST' && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }) };
  }
  function selected(body: object | string) {
    const context = ctx(body);
    context.request.headers.set('x-home-agent', agent);
    return context;
  }
  return { ctx, selected, gate, env };
}
async function response(r: Response, status: number, setCookie: string | null = null) {
  expect(r.status).toBe(status);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(r.headers.get('referrer-policy')).toBe('no-referrer');
  expect(r.headers.get('set-cookie')).toBe(setCookie);
  const body = await r.text();
  expect(body).not.toContain(session.slice(2));
  expect(body).not.toContain('sensitive');
  return JSON.parse(body);
}
async function refused(r: Response) {
  expect(await response(r, 403)).toEqual({ error: expect.any(String) });
}

describe('Private sign-in broker', () => {
  it('pins the ceremony, audience and account, and exposes the session only through a short host cookie', async () => {
    const { ctx, gate } = fixture();
    for (const automatic of [false, true]) {
      const request = ctx();
      if (automatic) request.request.headers.delete('x-home-private');
      const r = await openPrivateAgent(request, login, automatic ? 'automatic' : undefined);
      expect(await response(r, 200, cookie + '; Max-Age=900' + flags)).toEqual({ status: 'reserved', agent });
    }
    expect(gate.open).toHaveBeenCalledTimes(2);
    expect(gate.open).toHaveBeenCalledWith(login);
    expect(gate.act).not.toHaveBeenCalled();
  });

  it('requires the exact approved origin even with no Host header and rejects foreign or mixed credentials', async () => {
    const { ctx, gate } = fixture();
    const check = async (context: ReturnType<typeof ctx>, input = login) => {
      await refused(await openPrivateAgent(context, input));
      await refused(await privateAgentAction(context));
    };
    for (const [name, value] of [
      ['origin', null], ['origin', iss + '/'], ['origin', 'https://other.example.test'],
      ['sec-fetch-site', 'same-site'], ['host', 'other.example.test'],
      ['x-home-private', null], ['x-home-private', 'other'], ['content-type', 'text/plain'],
      ['authorization', 'Bearer sensitive'], ['x-home-return', 'existing'],
    ] as const) {
      const context = ctx();
      if (value === null) context.request.headers.delete(name);
      else context.request.headers.set(name, value);
      await check(context);
    }
    const foreign = 'https://foreign.example.test';
    const unlisted = ctx({}, foreign + path);
    unlisted.request.headers.set('origin', foreign);
    await check(unlisted, { ...login, iss: foreign });
    const split = ctx({}, foreign + path);
    split.request.headers.set('host', host);
    await check(split);
    await check(ctx({}, iss + path + '?token=sensitive'));
    await check(ctx({}, iss + path, 'GET'));
    await refused(await openPrivateAgent(ctx(), login, 'automatic'));
    expect(gate.open).not.toHaveBeenCalled();
    expect(gate.act).not.toHaveBeenCalled();
  });

  it('refuses unconfigured or mismatched requests before calling the gate', async () => {
    const { ctx, gate, env } = fixture();
    for (const over of [{ iss: iss + '/' }, { aud: 'demo-sso' }, { chainId: chainId + 1 }, { agent: hex('00', 20) }])
      await refused(await openPrivateAgent(ctx(), { ...login, ...over }));
    delete env.PRIVATE_AGENT_GATE;
    await refused(await openPrivateAgent(ctx(), login));
    await refused(await privateAgentAction(ctx()));
    expect(gate.open).not.toHaveBeenCalled();
    expect(gate.act).not.toHaveBeenCalled();
  });

  it('limits return files to an exact existing reservation on automatic email sign-in', async () => {
    const { ctx, gate } = fixture();
    const returning = (target = 'existing') => {
      const q = ctx({}, iss + '/connect/email/verify');
      q.request.headers.delete('x-home-private');
      q.request.headers.set('x-home-return', target);
      return q;
    };
    await refused(await openPrivateAgent(returning('eip155:' + chainId + ':' + delegate), login, 'automatic'));
    const linked = returning();
    linked.request.headers.set('authorization', 'Bearer sensitive');
    await refused(await openPrivateAgent(linked, login, 'automatic'));
    const explicit = returning();
    explicit.request.headers.set('x-home-private', 'reserved-v1');
    await refused(await openPrivateAgent(explicit, login));
    await refused(await openPrivateAgent(returning(), { ...login, proof: {
      kind: 'siwe-eoa', eoa: agent, message: 'sensitive', nonce: grant, signature: grant,
    } }, 'automatic'));
    expect(gate.state).not.toHaveBeenCalled();
    for (const state of ['absent', 'deployed', 'unavailable']) {
      gate.state.mockResolvedValueOnce(state);
      await refused(await openPrivateAgent(returning(), login, 'automatic'));
    }
    expect(gate.open).not.toHaveBeenCalled();
    for (const target of ['existing', 'eip155:' + chainId + ':' + agent]) {
      const r = await openPrivateAgent(returning(target), login, 'automatic');
      expect(await response(r, 200, cookie + '; Max-Age=900' + flags)).toEqual({ status: 'reserved', agent });
    }
    expect(gate.open).toHaveBeenCalledTimes(2);
  });

  it('withholds cookies on malformed, mismatched, stale or excessive gate sessions and on errors', async () => {
    const { ctx, gate } = fixture();
    for (const raw of [null, undefined, {}, ...[
      { session: hex('00', 32) }, { session: 'sensitive' }, { agent: delegate }, { method: 'passkey' },
      { expires: now }, { expires: now + 901 }, { expires: now + 1.5 }, { token: 'sensitive' },
    ].map(over => ({ ...opened, ...over }))]) {
      gate.open.mockResolvedValueOnce(raw);
      await refused(await openPrivateAgent(ctx(), login));
    }
    gate.open.mockRejectedValueOnce(Error('sensitive ' + session));
    await refused(await openPrivateAgent(ctx(), login));
  });
});

describe('Reserved agent barrier', () => {
  it('uses the chain-qualified agent and blocks implicit deployment of a reservation', async () => {
    const { ctx, gate } = fixture();
    const r = await reservedAgentBarrier(ctx(), 'eip155:' + chainId + ':' + agent.toUpperCase());
    expect(await response(r!, 409)).toEqual({ status: 'reserved', path: '/private-agent', error: expect.any(String) });
    expect(gate.state).toHaveBeenCalledExactlyOnceWith({ iss, chainId, agent });
    expect(gate.open).not.toHaveBeenCalled();
  });
  it('permits only deployed, absent or an explicitly unconfigured legacy installation', async () => {
    const { ctx, gate, env } = fixture();
    for (const state of ['deployed', 'absent']) {
      gate.state.mockResolvedValueOnce(state);
      expect(await reservedAgentBarrier(ctx(), agent)).toBeNull();
    }
    delete env.PRIVATE_AGENT_GATE;
    expect(await reservedAgentBarrier(ctx(), agent)).toBeNull();
    expect(gate.state).toHaveBeenCalledTimes(2);
  });
  it('never interprets an invalid account, issuer, service outage or unknown state as absent', async () => {
    const { ctx, gate } = fixture();
    await refused((await reservedAgentBarrier(ctx(), 'eip155:1:' + agent))!);
    await refused((await reservedAgentBarrier(ctx(), 'bad'))!);
    await refused((await reservedAgentBarrier(ctx({}, 'https://other.example.test' + path), agent))!);
    expect(gate.state).not.toHaveBeenCalled();
    for (const state of ['unavailable', null, undefined, false, {}, 'unknown']) {
      gate.state.mockResolvedValueOnce(state);
      await refused((await reservedAgentBarrier(ctx(), agent))!);
    }
    gate.state.mockRejectedValueOnce(Error('sensitive ' + session));
    await refused((await reservedAgentBarrier(ctx(), agent))!);
  });
});

describe('Private action route', () => {
  it('reports only availability and keeps configuration failures distinct from legacy mode', async () => {
    const { ctx, gate, env } = fixture();
    expect(await response(GET(), 200)).toEqual({ enabled: true });
    expect(gate.state).not.toHaveBeenCalled();
    delete env.PRIVATE_AGENT_GATE;
    expect(await response(GET(), 200)).toEqual({ enabled: false });
    makeEnv.mockReturnValue({ PRIVATE_AGENT_GATE: {} });
    await response(GET(), 503);
    makeEnv.mockImplementation(() => { throw Error('sensitive ' + session); });
    await response(GET(), 503);
    await response(await POST(ctx().request), 503);
  });

  it('forwards only the exact scope, dedicated session and selected command', async () => {
    const { ctx, selected, gate } = fixture();
    const home = ctx();
    home.request.headers.set('cookie', '__Secure-ap_sid=ordinary; ' + cookie);
    expect(await response(await POST(home.request), 200)).toEqual(summary);
    expect(gate.act).toHaveBeenCalledExactlyOnceWith({ agent, session, iss, chainId, command: { action: 'summary' } });
    for (const [input, output] of [
      [approve, { action: 'delegate', record }], [read, { action: 'read', displayName: 'Ada' }], [withdraw, { action: 'withdraw' }],
    ] as const) {
      gate.act.mockResolvedValueOnce(output);
      expect(await response(await privateAgentAction(selected(input)), 200)).toEqual(output);
      expect(gate.act).toHaveBeenLastCalledWith({ agent, session, iss, chainId, command: input });
    }
  });

  it('rejects invalid cookies, mixed agents, missing consent, unknown commands and overlong bodies before dispatch', async () => {
    const { ctx, selected, gate } = fixture();
    for (const value of ['', '__Secure-ap_sid=ordinary', cookie + '; ' + cookie, cookie + '.extra',
      cookie.replace(agent, hex('00', 20)), cookie.replace(session, hex('00', 32)), cookie.slice(0, -1)]) {
      const home = ctx();
      home.request.headers.set('cookie', value);
      await refused(await privateAgentAction(home));
    }
    for (const action of [approve, read, withdraw]) await refused(await privateAgentAction(ctx(action)));
    for (const action of [approve, read, withdraw, { action: 'summary' }, { action: 'logout' }]) {
      const home = ctx(action);
      home.request.headers.set('x-home-agent', delegate);
      await refused(await privateAgentAction(home));
    }
    for (const invalid of ['{', ' '.repeat(1024) + JSON.stringify({ action: 'summary' }), { action: 'sign' },
      { action: 'delegate', delegate }, { ...approve, confirm: false }, { ...approve, delegate: agent },
      { ...read, owner: agent }, { action: 'summary', session }, { ...withdraw, token: 'sensitive' }])
      await refused(await privateAgentAction(selected(invalid)));
    expect(gate.act).not.toHaveBeenCalled();
  });

  it('rejects malformed, stale, mismatched and session-bearing replies without echoing any private inputs', async () => {
    const { selected, gate } = fixture();
    for (const over of [{ agent: delegate }, { chainId: chainId + 1 }, { session }, { expires: now }, { expires: now + 901 },
      { method: 'passkey' }, { grants: [record, record] }, { grants: [{ ...record, grant: session }] },
      { grants: [{ ...record, expires: now }] }, { grants: [{ ...record, delegate: agent }] }]) {
      gate.act.mockResolvedValueOnce({ ...summary, ...over });
      await refused(await privateAgentAction(selected({ action: 'summary' })));
    }
    for (const raw of [null, { action: 'withdraw' }, { action: 'read', displayName: '  ' },
      { action: 'read', displayName: 'Ada', session }, { action: 'read', displayName: 'Ada ' + session }]) {
      gate.act.mockResolvedValueOnce(raw);
      await refused(await privateAgentAction(selected(read)));
    }
    for (const over of [{ delegate: hex('de', 20) }, { expires: now }, { expires: now + 901 }, { grant: session }]) {
      gate.act.mockResolvedValueOnce({ action: 'delegate', record: { ...record, ...over } });
      await refused(await privateAgentAction(selected(approve)));
    }
    gate.act.mockRejectedValueOnce(Error('sensitive ' + session));
    await refused(await privateAgentAction(selected(withdraw)));
  });

  it('clears the cookie on a valid logout request and confirms only an exact acknowledgement', async () => {
    const { ctx, gate } = fixture();
    const clear = '__Host-ap-private=; Max-Age=0' + flags;
    const logout = { action: 'logout' };
    gate.act.mockResolvedValueOnce(logout);
    expect(await response(await privateAgentAction(ctx(logout)), 200, clear)).toEqual(logout);
    for (const raw of [null, { action: 'withdraw' }, { ...logout, session }]) {
      gate.act.mockResolvedValueOnce(raw);
      await response(await privateAgentAction(ctx(logout)), 403, clear);
    }
    gate.act.mockRejectedValueOnce(Error('sensitive ' + session));
    await response(await privateAgentAction(ctx(logout)), 403, clear);
  });
});

describe('Private personal record commands', () => {
  const id = crypto.randomUUID(), kind = 'note';
  const note = { id, title: 'A private note', body: '🪴'.repeat(8192), revision: 0 };
  const save = { action: 'save', kind, record: note };
  const get = { action: 'get', kind, id };
  const list = { action: 'list', kind };
  const remove = { action: 'remove', kind, id, revision: 1 };
  const stored = { ...note, revision: 1 };
  const meta = { id, title: note.title, revision: 1 };

  it('permits bounded saves and only owner-selected commands and exact replies', async () => {
    const { gate, selected } = fixture();
    for (const [query, answer] of [
      [save, { action: 'save', kind, record: stored }], [get, { action: 'get', kind, record: stored }],
      [list, { action: 'list', kind, records: [meta] }], [remove, { action: 'remove', kind, id }],
    ] as const) {
      gate.act.mockResolvedValueOnce(answer);
      expect(await response(await privateAgentAction(selected(query)), 200)).toEqual(answer);
      expect(gate.act).toHaveBeenLastCalledWith({ iss, chainId, agent, session, command: query });
    }
  });

  it('rejects cross-agent access, paths, padded payloads and oversize Unicode before dispatch', async () => {
    const { ctx, gate, selected } = fixture();
    for (const command of [get, save, list, remove]) await refused(await privateAgentAction(ctx(command)));
    for (const query of [
      { ...save, owner: agent }, { ...list, kind: 'credential.received' }, { ...get, id: '../plan' },
      { ...save, record: { ...note, body: note.body + 'a' } }, { ...save, record: { ...note, revision: -1 } },
      { ...save, record: { ...note, body: '\ud800' } }, { ...save, record: { ...note, title: '\nfoo' } },
      { ...save, record: { ...note, resource: 'vault:profile' } }, { ...remove, revision: 0 },
      ' '.repeat(1024) + JSON.stringify(list), ' '.repeat(200 * 1024) + JSON.stringify(save),
    ]) await refused(await privateAgentAction(selected(query)));
    expect(gate.act).not.toHaveBeenCalled();
  });

  it('withholds incorrect identifiers, extra fields, mismatched contents and false revision acknowledgments', async () => {
    const { gate, selected } = fixture();
    for (const [query, answer] of [
      [save, { ...save, record: { ...stored, revision: 3 } }], [save, { ...save, record: { ...stored, body: 'changed' } }],
      [get, { action: 'get', kind: 'contact', record: stored }], [get, { action: 'get', kind, record: { ...stored, id: crypto.randomUUID() } }],
      [list, { ...list, records: [stored] }], [list, { ...list, records: [meta, meta] }],
      [remove, { action: 'remove', kind, id: crypto.randomUUID() }],
    ] as const) {
      gate.act.mockResolvedValueOnce(answer);
      await refused(await privateAgentAction(selected(query)));
    }
  });
});
