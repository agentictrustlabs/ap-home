// A PERSON'S AGENT AT ITS OWN WEB ADDRESS (Ring 0 spec 469 §4), END TO END: the Home's handler at the personal host, the
// runtime's own routes, her real InteractionsDO, the browser's own statement, and last a stranger's check with the stock
// did:web resolver and chain reads. Stand-ins: the network, two chains (accounts on one, names on the other), her vault
// (one map), and her credential (one local key the account's ERC-1271 accepts).
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, namehash, parseAbi, recoverAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { env as workerEnv } from 'cloudflare:workers';
import { agentWebBindingDigest, agentWebBindingOf, type AgentWebBindingV1 } from '@agenticprimitives/registry-kit';
import { withRealAudit } from './helpers/audit-store.js';
import { onAgentWebA2a, onAgentWebDocument } from '../../home/server/agent-web';
import { checkAgentWeb } from '../../../scripts/verify-agent-web.mts';

const CHAIN = 34348, NAMES = 41, ZONE = 'hope.example.test', HOST = `reviewer.${ZONE}`, RUNTIME = 'https://runtime.example.test', EDGE = 'https://edge.example.test';
const RPC = 'https://rpc.example.test', NAMES_RPC = 'https://names.example.test', ISS = `https://${ZONE}`, ORIGIN = ISS;
const REGISTRY = `0x${'ab'.repeat(20)}` as Address, RESOLVER = `0x${'ac'.repeat(20)}` as Address, LOCAL = `0x${'ad'.repeat(20)}` as Address;
const PERSON = `0x${'11'.repeat(20)}` as Address, OTHER = `0x${'22'.repeat(20)}` as Address, KEY = privateKeyToAccount(generatePrivateKey());
// The names root is read once per Worker, so it is set before the runtime is loaded.
Object.assign(workerEnv, { NAMES_ROOT_RPC_URL: NAMES_RPC, NAMES_ROOT_CHAIN_ID: String(NAMES), NAMES_ROOT_REGISTRY: REGISTRY, NAMES_ROOT_UNIVERSAL_RESOLVER: RESOLVER });
const { default: app } = await import('../src/index.js');
const { InteractionsDO } = await import('../src/interactions-do.js');
const { webIdentityBinding } = await import('../../home/src/home/agent-web-identity');

const abi = parseAbi(['function owner(bytes32) view returns (address)', 'function recordState(bytes32) view returns (bool, uint64)', 'function resolveName(bytes32) view returns (address)',
  'function reverseResolveString(address) view returns (string)', 'function custodyEpoch() view returns (uint64)', 'function isCustodian(address) view returns (bool)', 'function isValidSignature(bytes32,bytes) view returns (bytes4)']);
interface Name { holder: Address; epoch: bigint; live: boolean }
let names: Map<string, Name>, primary: Map<string, string>, custodyEpoch: bigint, chainDown: boolean, vaultDown: boolean, asked: { url: string; headers: Headers; body: string }[], reads: string[];
let objects: Map<string, { store: Map<string, unknown>; vault: Map<string, unknown>; enabled: boolean; fetch(r: Request): Promise<Response> }>;

const at = (node: Hex) => [...names].find(([n]) => namehash(n) === node)?.[1];
async function rpc(url: string, m: { id: number; method: string; params: { to?: string; data?: Hex }[] }) {
  reads.push(m.method);
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result }), no = () => ({ jsonrpc: '2.0', id: m.id, error: { code: 3, message: 'execution reverted' } });
  const here = url.startsWith(RPC);
  if (m.method === 'eth_chainId') return ok(`0x${(here ? CHAIN : NAMES).toString(16)}`);
  if (m.method === 'eth_getCode') return ok([PERSON, OTHER].includes(String(m.params[0]).toLowerCase() as Address) && here ? '0x6000' : '0x');
  if (m.method !== 'eth_call') return no();
  let call; try { call = decodeFunctionData({ abi, data: m.params[0]!.data! }); } catch { return no(); }
  const to = m.params[0]!.to!.toLowerCase(), enc = (t: string, v: unknown) => ok(encodeAbiParameters([{ type: t }], [v])), a = call.args as readonly never[];
  if (!here && to === REGISTRY && call.functionName === 'owner') return enc('address', at(a[0])?.holder ?? `0x${'0'.repeat(40)}`);
  if (!here && to === REGISTRY && call.functionName === 'recordState') return ok(encodeAbiParameters([{ type: 'bool' }, { type: 'uint64' }], [at(a[0])?.live ?? false, at(a[0])?.epoch ?? 0n]));
  if (!here && to === RESOLVER && call.functionName === 'resolveName') return enc('address', at(a[0])?.live ? at(a[0])!.holder : `0x${'0'.repeat(40)}`);
  if (!here && to === RESOLVER && call.functionName === 'reverseResolveString') return enc('string', primary.get(String(a[0]).toLowerCase()) ?? '');
  if (here && call.functionName === 'custodyEpoch') return enc('uint64', custodyEpoch);
  if (here && call.functionName === 'isCustodian') return enc('bool', to === PERSON && String(a[0]).toLowerCase() === KEY.address.toLowerCase());
  if (here && call.functionName === 'isValidSignature')
    return enc('bytes4', to === PERSON && (await recoverAddress({ hash: a[0], signature: a[1] }).catch(() => '')) === KEY.address ? '0x1626ba7e' : '0xffffffff');
  return no();
}

const b64 = (b: Uint8Array | string) => Buffer.from(b).toString('base64url');
let signer: CryptoKey, jwks: unknown;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k', alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
async function session(principal: Record<string, unknown> = {}, sub = PERSON) {
  const now = Math.floor(Date.now() / 1000);
  const si = `${b64(JSON.stringify({ alg: 'ES256', kid: 'k', typ: 'agent-session+jwt' }))}.${b64(JSON.stringify({ iss: ISS, aud: 'home', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(),
    assurance: 'onchain-confirmed', principal: { kind: 'siwe-eoa', id: KEY.address, assurance: 'onchain-confirmed', role: 'custody-grade', ...principal } }))}`;
  return `${si}.${b64(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, new TextEncoder().encode(si))))}`;
}

const base = withRealAudit({ CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: ORIGIN, BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'home', CSRF_SECRET: 'ab'.repeat(32), AGENT_NAME_PARENT: 'me',
  AGENT_NAME_REGISTRY: LOCAL, AGENT_NAME_UNIVERSAL_RESOLVER: LOCAL, A2A_PUBLIC_BASE_DOMAIN: 'runtime.example.test', DEMO_EDGE_URL: EDGE, MCP_URL: 'https://vault.example.test', AGENT_WEB_ZONE: ZONE });
const object = (owner: string) => {
  const had = objects.get(owner); if (had) return had;
  const store = new Map<string, unknown>([['state', { grant: { delegator: owner } }]]), vault = new Map<string, unknown>();
  const dobj = new InteractionsDO({ id: { name: owner }, waitUntil() {}, storage: { get: async (k: string) => structuredClone(store.get(k)), put: async (k: string, v: unknown) => void store.set(k, structuredClone(v)),
    delete: async (k: string) => store.delete(k), list: async () => new Map() } } as never, base as never, {} as never);
  const o = { store, vault, enabled: true, fetch: (r: Request) => dobj.fetch(r) };
  // Her vault is the MCP behind her grant; here, one map that can be down or not yet granted.
  Object.assign(dobj, { grantIsCurrent: () => o.enabled,
    vaultFor: () => ({ read: async ({ resource }: { resource: string }) => { if (vaultDown) throw Error('down'); return { data: structuredClone(vault.get(resource)) }; },
      write: async ({ resource, data }: { resource: string; data: unknown }) => { if (vaultDown) throw Error('down'); vault.set(resource, structuredClone(data)); } }) });
  objects.set(owner, o); return o;
};
const runtimeEnv = (over: Record<string, unknown> = {}) => ({ ...base, INTERACTIONS: { idFromName: (n: string) => n, get: (n: string) => ({ fetch: (r: Request) => object(n).fetch(r) }) }, ...over }) as never;
const toRuntime = (path: string, init: RequestInit = {}, over = {}) => app.fetch(new Request(RUNTIME + path, init), runtimeEnv(over));

let real: typeof fetch;
const HOME = { AGENT_WEB_ZONE: ZONE, A2A_CUSTODY_URL: RUNTIME, DEMO_EDGE_URL: EDGE };
/** The Home at a personal host, as its rewrites and its one route have it. */
async function home(url: string, init: RequestInit = {}, env: Record<string, string | undefined> = HOME): Promise<Response> {
  const path = new URL(url).pathname, request = new Request(url, init);
  if (path === '/api/a2a') return onAgentWebA2a(request, env);
  return onAgentWebDocument(request, path.replace('/.well-known/', ''), env);
}
beforeEach(() => {
  names = new Map([['reviewer.me', { holder: PERSON, epoch: 3n, live: true }], ['someone.me', { holder: OTHER, epoch: 0n, live: true }]]);
  primary = new Map([[PERSON, 'reviewer.me'], [OTHER, 'someone.me']]);
  custodyEpoch = 2n; chainDown = vaultDown = false; asked = []; reads = []; objects = new Map();
  real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init), url = r.url, json = (b: unknown) => Response.json(b);
    if (url === `${ISS}/jwks`) return json(jwks);
    if (url.startsWith(RPC) || url.startsWith(NAMES_RPC)) { if (chainDown) throw Error('down'); const m = await r.json(); return json(Array.isArray(m) ? await Promise.all(m.map((x) => rpc(url, x))) : await rpc(url, m)); }
    if (url.startsWith(RUNTIME)) return app.fetch(r, runtimeEnv());
    if (url.startsWith(EDGE)) { asked.push({ url, headers: r.headers, body: await r.text() }); return new Response('data: {"ok":true}\n\n', { headers: { 'content-type': 'text/event-stream', 'set-cookie': 'a=b' } }); }
    if (new URL(url).hostname.endsWith('.' + ZONE)) return home(url, { method: r.method, headers: r.headers });
    return new Response('no', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = real; });

async function act(body: unknown, token?: string | null, over = {}, origin = ORIGIN) {
  const t = await toRuntime('/auth/csrf', { headers: { origin: ORIGIN } });
  const r = await toRuntime('/session/agent-web-identity', { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json', cookie: (t.headers.get('set-cookie') ?? '').split(';')[0]!,
    'x-csrf-token': ((await t.json()) as { token: string }).token, ...(token === null ? {} : { authorization: 'Bearer ' + (token ?? await session()) }) } }, over);
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
/** What her browser signs, from what the runtime told it and what the chain says. */
async function statement(change: Partial<AgentWebBindingV1> = {}, by = KEY) {
  const s = (await act({ action: 'status' })).body as never as Parameters<typeof webIdentityBinding>[0]['status'];
  const b = webIdentityBinding({ owner: PERSON, status: s, zone: ZONE, nameRegistry: `eip155:${NAMES}:${REGISTRY}`, now: Math.floor(Date.now() / 1000),
    chain: { holder: PERSON, live: true, nameEpoch: Number(names.get('reviewer.me')!.epoch), custodyEpoch: Number(custodyEpoch) } });
  const binding = { ...b!, ...change };
  return { binding, signature: await by.sign({ hash: agentWebBindingDigest(binding) }) };
}
const publish = async (change?: Partial<AgentWebBindingV1>, by?: typeof KEY) => act({ action: 'publish', statement: await statement(change, by) });
const DID = `https://${HOST}/.well-known/did.json`, CARD = `https://${HOST}/.well-known/agent-card.json`, A2A = `https://${HOST}/api/a2a`;
const answer = async (r: Response) => ({ status: r.status, type: r.headers.get('content-type'), body: await r.text() });
const NONE = { status: 404, type: 'application/json', body: '{"error":"not_found"}' };
const all = async (host = HOST) => Promise.all([home(`https://${host}/.well-known/did.json`), home(`https://${host}/.well-known/agent-card.json`), home(`https://${host}/api/a2a`, { method: 'POST', body: '{}' })].map(async (r) => answer(await r)));
const trusted = { chainId: CHAIN, rpc: RPC, names: { chainId: NAMES, registry: REGISTRY, rpc: NAMES_RPC } };

describe('nothing is published until she says so', () => {
  it('an unknown host, and one whose person never published, are answered alike and as JSON', async () => {
    expect((await act({ action: 'status' })).body).toMatchObject({ state: 'off', host: HOST, name: 'reviewer.me', sequence: 0 });
    for (const host of [HOST, `nobody.${ZONE}`, `a.b.${ZONE}`, ZONE, `reviewer.evil.test`]) expect(await all(host)).toEqual([NONE, NONE, NONE]);
    expect(asked).toEqual([]);
    expect(object(PERSON).vault.size).toBe(0); // looking is not choosing
  });
  it('only her own custody-grade session from this estate may choose', async () => {
    expect((await act({ action: 'status' }, null)).status).toBe(401);
    expect((await act({ action: 'status' }, undefined, {}, 'https://evil.test')).status).not.toBe(200);
    expect((await act({ action: 'status' }, await session({ role: 'login-grade' }))).status).toBe(403);
    expect((await act({ action: 'publish', statement: await statement() }, await session({ id: privateKeyToAccount(generatePrivateKey()).address }))).status).toBe(403);
    expect((await act({ action: 'publish' })).status).toBe(400);
    expect((await act({ action: 'withdraw', host: 'x' })).status).toBe(400);
    expect(await all()).toEqual([NONE, NONE, NONE]);
  });
});

describe('published', () => {
  it('serves the document, the card and the A2A door, and a stranger can check it with the stock resolver', async () => {
    expect(await publish()).toEqual({ status: 200, body: { state: 'published', host: HOST } });
    const did = await home(DID), doc = await did.clone().json();
    expect([did.status, did.headers.get('content-type'), did.headers.get('cache-control')]).toEqual([200, 'application/did+json', 'no-store']);
    expect(Object.keys(doc).sort()).toEqual(['@context', 'alsoKnownAs', 'id', 'service']); // no key is claimed
    expect(doc).toMatchObject({ id: `did:web:${HOST}`, alsoKnownAs: [`did:pkh:eip155:${CHAIN}:${PERSON}`] });
    expect(agentWebBindingOf(doc)!.binding).toMatchObject({ agentName: 'reviewer.me', nameRegistry: `eip155:${NAMES}:${REGISTRY}`, nameEpoch: 3, custodyEpoch: 2, sequence: 1 });
    const card = await (await home(CARD)).json() as Record<string, unknown>;
    expect(JSON.stringify(card)).toContain(`https://${HOST}/api/a2a`);
    expect(JSON.stringify(card)).not.toContain(EDGE);
    expect(await checkAgentWeb(HOST, trusted)).toEqual([]);
    expect(reads).not.toContain('eth_getLogs');
    expect((await act({ action: 'status' })).body).toMatchObject({ state: 'published', publishedHost: HOST });
    expect(await all(`someone.${ZONE}`)).toEqual([NONE, NONE, NONE]);
  });
  it('a released card is served byte for byte', async () => {
    await publish();
    const bytes = '{"name":"Reviewer","signatures":[]}', over = { RELEASED_CARDS: { get: async (k: string) => k === `released-card:${PERSON}` ? JSON.stringify({ digest: `sha256:${'a'.repeat(64)}`, releaseId: 'r1', bytes }) : null } };
    expect(await (await toRuntime(`/agent-web/${HOST}/agent-card.json`, {}, over)).text()).toBe(bytes);
  });
  it('passes an A2A request to the edge under her name, with the caller’s authority and none of its routing', async () => {
    await publish();
    const r = await home(A2A, { method: 'POST', body: '{"jsonrpc":"2.0"}', headers: { 'content-type': 'application/json', authorization: 'A2A-Session abc', cookie: 'home=1', 'x-agent-subdomain': 'someone', 'x-public-origin': 'https://evil.test',
      'x-forwarded-host': `someone.${ZONE}`, 'x-agentic-gateway-assertion': 'forged', 'x-ap-internal': 'forged' } });
    expect([r.status, r.headers.get('content-type'), r.headers.get('set-cookie'), await r.text()]).toEqual([200, 'text/event-stream', null, 'data: {"ok":true}\n\n']);
    expect(asked[0]!.url).toBe(`${EDGE}/api/a2a/reviewer.me`);
    expect(asked[0]!.body).toBe('{"jsonrpc":"2.0"}');
    expect([...asked[0]!.headers.keys()].sort()).toEqual(['authorization', 'content-type']);
    expect((await home(A2A)).status).toBe(405);
    expect((await home(A2A, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
    expect(asked).toHaveLength(1);
  });
  it('a header can neither name an agent nor borrow a published host', async () => {
    await publish();
    const spoof = { 'x-agent-subdomain': 'reviewer', 'x-forwarded-host': HOST, 'x-public-origin': `https://${HOST}` };
    expect(await answer(await home(`https://someone.${ZONE}/.well-known/did.json`, { headers: spoof }))).toEqual(NONE);
    expect(await answer(await home(`https://${ZONE}/.well-known/did.json`, { headers: spoof }))).toEqual(NONE);
    expect(await answer(await toRuntime(`/agent-web/someone.${ZONE}/did.json`, { headers: spoof }))).toEqual(NONE);
    expect(((await (await home(DID, { headers: { 'x-agent-subdomain': 'someone' } })).json()) as { id: string }).id).toBe(`did:web:${HOST}`);
  });
});

describe('what ends it', () => {
  it('a name that moved, was registered again, or lapsed; a new custody epoch', async () => {
    await publish();
    const mine = names.get('reviewer.me')!, ends: (() => void)[] = [
      () => names.set('reviewer.me', { ...mine, holder: OTHER, epoch: 4n }), () => names.set('reviewer.me', { ...mine, epoch: 5n }),
      () => names.set('reviewer.me', { ...mine, live: false }), () => names.delete('reviewer.me'), () => { custodyEpoch = 3n; }];
    for (const end of ends) {
      end();
      expect(await all()).toEqual([NONE, NONE, NONE]);
      names.set('reviewer.me', mine);
      if (custodyEpoch !== 2n) { expect((await act({ action: 'status' })).body.state).toBe('ended'); custodyEpoch = 2n; }
      expect((await home(DID)).status).toBe(200);
    }
    expect(asked).toEqual([]);
  });
  it('withdrawing: gone at once, and the old statement never publishes again', async () => {
    const old = await statement(), kept = (await act({ action: 'publish', statement: old }), await (await home(DID)).json());
    expect(await act({ action: 'withdraw' })).toEqual({ status: 200, body: { state: 'withdrawn', recorded: true } });
    expect(await all()).toEqual([NONE, NONE, NONE]);
    expect(object(PERSON).vault.get('agent-cards:web-identity')).toMatchObject({ status: 'withdrawn', statement: null, sequence: 2 });
    expect(await act({ action: 'publish', statement: old })).toEqual({ status: 409, body: { error: 'changed' } });
    expect(kept).toHaveProperty('id');
    expect((await publish()).status).toBe(200); // a new statement, one number on
    expect(agentWebBindingOf(await (await home(DID)).json())!.binding.sequence).toBe(3);
  });
  it('withdrawing works while her vault is down, and her vault catches up', async () => {
    await publish(); vaultDown = true;
    expect((await act({ action: 'withdraw' })).body).toEqual({ state: 'withdrawn', recorded: false });
    expect(await all()).toEqual([NONE, NONE, NONE]);
    vaultDown = false;
    expect((await act({ action: 'status' })).body.state).toBe('withdrawn');
    expect(object(PERSON).vault.get('agent-cards:web-identity')).toMatchObject({ status: 'withdrawn', sequence: 2 });
  });
  it('the serving copy is rebuilt from the vault', async () => {
    await publish(); object(PERSON).store.delete('web-identity.serving');
    expect(await all()).toEqual([NONE, NONE, NONE]);
    expect((await act({ action: 'status' })).body.state).toBe('published');
    expect((await home(DID)).status).toBe(200);
  });
});

describe('what is refused at publication', () => {
  it('another host, chain, account, registry, name, epoch, end date, number or signer', async () => {
    const now = Math.floor(Date.now() / 1000), cases: [Partial<AgentWebBindingV1>, string][] = [
      [{ did: `did:web:someone.${ZONE}` }, 'did_mismatch'], [{ canonicalAgentId: `eip155:1:${PERSON}` }, 'chain_mismatch'], [{ canonicalAgentId: `eip155:${CHAIN}:${OTHER}` }, 'account_mismatch'],
      [{ nameRegistry: `eip155:${CHAIN}:${REGISTRY}` }, 'name_not_held'], [{ agentName: 'someone.me' }, 'name_required'], [{ nameEpoch: 2 }, 'name_epoch_changed'], [{ custodyEpoch: 1 }, 'stale_custody_epoch'],
      [{ notBefore: now - 100, notAfter: now - 10 }, 'expired'], [{ sequence: 9 }, 'changed']];
    for (const [change, error] of cases) expect(await publish(change)).toEqual({ status: 409, body: { error } });
    expect(await publish({}, privateKeyToAccount(generatePrivateKey()) as typeof KEY)).toEqual({ status: 409, body: { error: 'signature_invalid' } });
    const s = await statement();
    expect(await act({ action: 'publish', statement: { ...s, email: 'x' } })).toEqual({ status: 400, body: { error: 'statement_invalid' } });
    expect((await act({ action: 'publish', statement: { ...s, binding: { ...s.binding, keyRole: 'authentication', keyThumbprint: 'A'.repeat(43) } } })).status).toBe(400);
    expect(object(PERSON).vault.size).toBe(0);
    expect(await all()).toEqual([NONE, NONE, NONE]);
  });
  it('a name claimed at a shared root, which lists no name for her account: her Home offers it, the chain says it is hers', async () => {
    primary.delete(PERSON);
    expect((await act({ action: 'status' })).body).toMatchObject({ state: 'off', host: null, name: null });
    const offered = (await act({ action: 'status', name: 'reviewer.me' })).body as never as Parameters<typeof webIdentityBinding>[0]['status'];
    expect(offered).toMatchObject({ state: 'off', host: HOST, name: 'reviewer.me' });
    const binding = webIdentityBinding({ owner: PERSON, status: offered, zone: ZONE, nameRegistry: `eip155:${NAMES}:${REGISTRY}`, now: Math.floor(Date.now() / 1000),
      chain: { holder: PERSON, live: true, nameEpoch: 3, custodyEpoch: 2 } })!;
    expect((await act({ action: 'publish', statement: { binding, signature: await KEY.sign({ hash: agentWebBindingDigest(binding) }) } })).status).toBe(200);
    expect(await checkAgentWeb(HOST, trusted)).toEqual([]);
    expect((await act({ action: 'status' })).body).toMatchObject({ state: 'published', publishedHost: HOST });
  });
  it("an offered name that is somebody else's, unknown or malformed is not hers, whatever the chain lists for her", async () => {
    for (const name of ['someone.me', 'nobody.me', 'reviewer.other', 'REVIEWER.me', '.me', 'a b.me'])
      expect([name, (await act({ action: 'status', name })).body]).toEqual([name, expect.objectContaining({ host: null, name: null })]);
    for (const name of [7, '', null, 'x'.repeat(300)]) expect((await act({ action: 'status', name })).status).toBe(400);
  });
  it('a vault that has no grant yet, and a person with no name of her own at the zone', async () => {
    object(PERSON).enabled = false;
    expect((await publish()).body).toEqual({ error: 'storage_not_enabled' });
    object(PERSON).enabled = true;
    const s = await statement(); primary.delete(PERSON); names.set('reviewer.me', { holder: OTHER, epoch: 3n, live: true });
    expect((await act({ action: 'status' })).body).toMatchObject({ state: 'off', host: null, name: null });
    expect((await act({ action: 'publish', statement: s })).body).toEqual({ error: 'name_required' });
  });
});

describe('everything else', () => {
  it('a chain that does not answer is 503, never “not found” and never a published answer', async () => {
    await publish(); chainDown = true;
    for (const r of await all()) expect(r).toEqual({ status: 503, type: 'application/json', body: '{"error":"unavailable"}' });
  });
  it('nobody is a person at `www`, whoever holds that name', async () => {
    const { webLabel } = await import('../src/agent-web-identity');
    expect([webLabel('www.zone.example', 'zone.example'), webLabel('ana.zone.example', 'zone.example')]).toEqual([null, 'ana']);
  });
  it('an estate that names no zone has none of this', async () => {
    const off = { AGENT_WEB_ZONE: undefined };
    expect(await answer(await toRuntime(`/agent-web/${HOST}/did.json`, {}, off))).toEqual(NONE);
    expect((await act({ action: 'status' }, undefined, off)).status).toBe(404);
    expect(await answer(await home(DID, {}, { ...HOME, AGENT_WEB_ZONE: undefined }))).toEqual(NONE);
  });
  it('the stranger’s check notices a document that was changed or moved', async () => {
    await publish(); names.set('reviewer.me', { holder: PERSON, epoch: 9n, live: true });
    expect(await checkAgentWeb(HOST, trusted)).toEqual([expect.stringContaining('does not resolve')]);
    names.set('reviewer.me', { holder: PERSON, epoch: 3n, live: true });
    const served = await (await home(DID)).json() as { alsoKnownAs: string[] }, through = globalThis.fetch;
    served.alsoKnownAs = [`did:pkh:eip155:${CHAIN}:${OTHER}`];
    globalThis.fetch = (async (i: RequestInfo | URL, o?: RequestInit) => String(i) === DID ? Response.json(served) : through(i, o)) as typeof fetch;
    expect(await checkAgentWeb(HOST, trusted)).toEqual([expect.stringContaining('the account is not the one')]);
  });
});
