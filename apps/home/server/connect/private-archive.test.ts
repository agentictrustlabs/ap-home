// Spec 470. Real broker signatures and session checks, local chain and key-service answers.
import { afterEach, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import { toFunctionSelector } from 'viem';
import { getServer, type Env } from '../_lib/server-broker';
import { recordSignout } from '../_lib/signout-time';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';
import { POST } from '../../app/connect/private-archive/route';

const makeEnv = vi.hoisted(() => vi.fn());
vi.mock('../../app/_lib/env', () => ({ makeEnv }));

const host = 'home.example.test', iss = 'https://' + host, aud = 'demo-sso';
const agent = '0xabababababababababababababababababababab', custodian = '0x2222222222222222222222222222222222222222';
const sub = toCanonicalAgentId(CHAIN_ID, agent);
const digest = '0x' + '37'.repeat(32);
const id = '52975635-d02d-4637-b2b7-bde5c796fc84';
const list = { action: 'list', kind: 'note' };
const get = { action: 'get', kind: 'note', id };
const meta = { id, title: 'A private title', revision: 4 };
const listed = { ...list, records: [meta] };
const single = { action: 'get', kind: 'note', record: { ...meta, body: 'Private contents' } };
const endpoint = iss + '/connect/private-archive';
const kms = 'https://kms.example.test', rpc = 'https://rpc.example.test';
const quantity = (n: number) => '0x' + n.toString(16);

afterEach(() => { vi.unstubAllGlobals(); makeEnv.mockReset(); });

async function fixture() {
  const archive = vi.fn(async (): Promise<unknown> => listed);
  const rows = new Map<string, string>();
  const env = {
    AUTH_CODES: {
      get: async (k: string) => rows.get(k) ?? null,
      put: async (k: string, v: string) => { rows.set(k, v); },
    },
    PRIVATE_AGENT_GATE: { archive },
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', (await generateBrokerKeypair('ES256')).privateKey)),
    BROKER_KID: 'test-key', DEMO_SSO_AUD: aud, ALLOWED_ISSUER_HOSTS: host, RPC_URL: rpc, A2A_CUSTODY_URL: kms,
  } as unknown as Env;
  makeEnv.mockReturnValue(env);
  const { signer } = await getServer(env);
  const principal = { kind: 'siwe-eoa', id: custodian, assurance: 'onchain-confirmed', role: 'custody-grade' } as const;
  const mint = (patch: Partial<Parameters<typeof mintAgentSession>[0]>) =>
    mintAgentSession({ sub, principal, assurance: 'onchain-confirmed', aud, iss, ttlSeconds: 600, ...patch }, signer);
  const token = await mint({});
  const state = { held: true, chain: CHAIN_ID, code: '0x6000', age: 0, key: true };
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: Request | string, opts: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === kms + '/auth/csrf') return Response.json({ token: 'csrf' });
    if (url === kms + '/custody/oidc/custodian') return Response.json({ ok: state.key, custodian });
    if (new URL(url).origin !== rpc) throw Error('No external fetch');
    const q = JSON.parse(String(opts.body ?? (input instanceof Request ? await input.text() : '')));
    let result: unknown;
    if (q.method === 'eth_chainId') result = quantity(state.chain);
    else if (q.method === 'eth_getBlockByNumber') result = {
      number: '0x2', hash: digest, timestamp: quantity(Math.floor(Date.now() / 1000) - state.age),
    };
    else if (q.method === 'eth_getCode') result = state.code;
    else if (q.method === 'eth_call') {
      const [{ data, to }, tag] = q.params;
      if (to !== agent || tag.blockHash !== digest || !tag.requireCanonical) throw Error('Unbound read');
      if (data === '0xb0d691fe') result = '0x' + CONTRACTS.entryPoint.slice(2).padStart(64, '0');
      else {
        calls.push(data);
        result = '0x' + (state.held ? '1' : '0').padStart(64, '0');
      }
    } else throw Error('Unexpected RPC');
    return Response.json({ id: q.id, jsonrpc: '2.0', result });
  });
  function send(body: object | string = list, headers: Record<string, string> = {}, url = endpoint) {
    return POST(new Request(url, { method: 'POST', headers: {
      authorization: 'Bearer ' + token, origin: iss, 'content-type': 'application/json',
      'x-home-agent': agent, 'sec-fetch-site': 'same-origin', ...headers,
    }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  }
  return { archive, env, principal, calls, send, mint, state, token };
}

async function refused(r: Response) {
  expect(r.status).toBe(403);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(await r.json()).toEqual({ error: 'private_archive_unavailable' });
}

it('rechecks a deployed owner for each read and forwards only the validated archive operation', async () => {
  const f = await fixture();
  const r = await f.send(list, { cookie: '__Host-ap-private=not-used' });
  expect(r.status).toBe(200);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(r.headers.get('referrer-policy')).toBe('no-referrer');
  expect(r.headers.get('set-cookie')).toBeNull();
  expect(await r.json()).toEqual(listed);
  expect(f.archive).toHaveBeenCalledWith({ iss, chainId: CHAIN_ID, agent, command: list });
  f.archive.mockResolvedValueOnce(single);
  expect(await (await f.send(get)).json()).toEqual(single);
  expect(f.archive).toHaveBeenLastCalledWith({ iss, chainId: CHAIN_ID, agent, command: get });
  expect(f.calls).toEqual(Array(2).fill(toFunctionSelector('isCustodian(address)') + custodian.slice(2).padStart(64, '0')));
});

it('checks the signed passkey and runtime-resolved email credential at the pinned block', async () => {
  const f = await fixture();
  const passkey = await f.mint({ principal: { ...f.principal, kind: 'passkey', id: digest } });
  const email = await f.mint({ principal: { ...f.principal, kind: 'oidc', id: 'https://email.example.test#abc' }, rotation: 0 });
  expect((await f.send(list, { authorization: 'Bearer ' + passkey })).status).toBe(200);
  expect((await f.send(list, { authorization: 'Bearer ' + email })).status).toBe(200);
  expect(f.calls).toEqual([toFunctionSelector('hasPasskey(bytes32)') + digest.slice(2),
    toFunctionSelector('isCustodian(address)') + custodian.slice(2).padStart(64, '0')]);
  f.state.held = false;
  await refused(await f.send(list, { authorization: 'Bearer ' + passkey }));
  f.state.held = true;
  f.state.key = false;
  await refused(await f.send(list, { authorization: 'Bearer ' + email }));
  expect(f.archive).toHaveBeenCalledTimes(2);
});

it('denies query, cookies alone, wrong origin, mismatched owner, large and mutating commands before RPC', async () => {
  const f = await fixture();
  const headers: Record<string, string>[] = [
    { origin: '' }, { origin: 'https://foreign.example.test' }, { host: 'other.example.test' },
    { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' },
    { authorization: '', cookie: '__Host-ap-private=' + agent + '.' + digest },
    { authorization: 'Bearer  ' + f.token }, { authorization: 'Bearer a.b.c' },
    { 'x-home-agent': custodian }, { 'x-home-agent': agent.toUpperCase() }, { 'x-home-agent': '' },
  ];
  for (const patch of headers) await refused(await f.send(list, patch));
  await refused(await f.send(list, {}, endpoint + '?token=forbidden'));
  for (const cmd of [JSON.stringify(list) + ' '.repeat(1024), { ...list, owner: agent }, { ...list, kind: 'unknown' },
    { action: 'remove', kind: 'note', id, revision: 4 }, { ...single, action: 'save' }, { action: 'summary' }])
    await refused(await f.send(cmd));
  expect(f.calls).toEqual([]);
  expect(f.archive).not.toHaveBeenCalled();
});

it('rejects other audiences, issuers, chain, demo, login-only and signed-out sessions', async () => {
  const f = await fixture();
  const demo = { ...f.principal, madeBy: 'demo-persona' };
  const invalid = await Promise.all([f.mint({ aud: 'different' }), f.mint({ iss: 'https://else.example.test' }),
    f.mint({ sub: toCanonicalAgentId(CHAIN_ID + 1, agent) }), f.mint({ principal: demo }),
    f.mint({ principal: { ...f.principal, role: 'login-grade' } }), f.mint({ assurance: 'asserted' })]);
  for (const token of invalid) await refused(await f.send(list, { authorization: 'Bearer ' + token }));
  await recordSignout(f.env.AUTH_CODES, sub);
  await refused(await f.send());
  expect(f.calls).toEqual([]);
  expect(f.archive).not.toHaveBeenCalled();
});

it('requires fresh, current deployment and custody on this chain', async () => {
  const f = await fixture();
  f.state.held = false;
  await refused(await f.send());
  f.state.held = true;
  f.state.chain++;
  await refused(await f.send());
  f.state.chain--;
  f.state.age = 300;
  await refused(await f.send());
  f.state.age = 0;
  f.state.code = '0x';
  await refused(await f.send());
  expect(f.archive).not.toHaveBeenCalled();
});

it('rejects unavailable or substituted archive replies and a sign-out during a read', async () => {
  const f = await fixture();
  for (const reply of [null, single, { ...listed, kind: 'task' }, { ...listed, records: [single.record] }]) {
    f.archive.mockResolvedValueOnce(reply);
    await refused(await f.send());
  }
  f.archive.mockResolvedValueOnce({ ...single, record: { ...single.record, id: crypto.randomUUID() } });
  await refused(await f.send(get));
  f.archive.mockRejectedValueOnce(Error('private text'));
  await refused(await f.send());
  f.archive.mockImplementationOnce(async () => { await recordSignout(f.env.AUTH_CODES, sub); return listed; });
  await refused(await f.send());
  makeEnv.mockReturnValue({ ...f.env, PRIVATE_AGENT_GATE: {} });
  await refused(await f.send());
});
