import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { privateKeyToAccount } from 'viem/accounts';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';
import { type Address, type Hex } from 'viem';
import { emptyState, generateSigner, exportPublicKey, type View } from 'ap-network';
import { PERSONAL_NETWORK_RECORD } from '@ap-home/shared';
import { handleNetwork, mandateData, type NetworkEnv, type NetworkMandate } from '../src/personal-network.js';
import {
  NetworkApprovalRequired,
  networkState,
  networkVault,
  NetworkConflict,
  type NetworkSnapshot,
} from '../src/network-state.js';
import app from '../src/index.js';
import { generateBrokerKeypair, mintIdToken, publishJwks } from '@agenticprimitives/connect';
import { AgentNamingClient } from '@agenticprimitives/agent-naming';
import * as membership from '../src/network-membership.js';
import * as broker from '../src/custody-oidc.js';

const origin = 'https://saltexchange.faithnet.town';
const accounts = ['1', '2', '3'].map((n) => privateKeyToAccount(('0x' + n.repeat(64)) as Hex));
const names = ['alice.me', 'bob.me', 'cara.me'];
const ids = accounts.map((a) => a.address.toLowerCase() as Address);
const [alice, bob, cara] = ids;
const hosts = ['https://first.test', 'https://second.test', 'https://second.test'];
const now = 1_800_000_000_000;
const claim = ('0x' + 'd'.repeat(64)) as Hex;
const schema = ('0x' + 'a'.repeat(64)) as Hex;
const zero = '0x' + '0'.repeat(64);

async function pilot() {
  const mandates: NetworkMandate[] = [];
  const keys: Record<string, string> = {};
  for (const [i, owner] of ids.entries()) {
    const signer = await generateSigner(owner, 'delegate-v1', true);
    keys[owner] = Buffer.from(await crypto.subtle.exportKey('pkcs8', signer.privateKey)).toString('base64url');
    const m = {
      owner,
      endpoint: hosts[i] + '/network/peer',
      keyId: signer.keyId,
      publicKey: await exportPublicKey(signer.publicKey),
      validFrom: now - 1000,
      expiresAt: now + 86400000,
      publicClaims: i === 2 ? [claim] : [],
    };
    mandates.push({ ...m, signature: await accounts[i].signTypedData(mandateData(34348, m)) });
  }
  const env = (host: string): NetworkEnv => ({
    ESTATE_ID: 'faithnet',
    CHAIN_ID: '34348',
    NETWORK_HOST: host,
    NETWORK_DIRECTORY: JSON.stringify(mandates),
    NETWORK_PUBLIC_CLAIMS: JSON.stringify([{ issuer: alice, schemaId: schema, label: 'Member' }]),
    NETWORK_PRIVATE_KEYS: JSON.stringify(
      Object.fromEntries(ids.filter((_id, i) => hosts[i] === host).map((id) => [id, keys[id]])),
    ),
  });
  const records = new Map<string, NetworkSnapshot>();
  const getAttestation = vi.fn(async () => ({
    uid: claim,
    issuer: alice,
    subject: cara,
    schemaId: schema,
    party2: zero.slice(0, 42),
    bilateralConsentRef: zero,
    revocationEpochBucket: 0n,
    credentialType: schema,
    refUID: zero,
  }));
  const isValid = vi.fn(async () => true);
  const vault = vi.fn((owner: string) =>
    networkVault(owner, (payload) =>
      networkState(
        owner,
        payload,
        async (key) => {
          expect(key).toBe(PERSONAL_NETWORK_RECORD);
          return structuredClone(records.get(owner) ?? null);
        },
        async (key, next) => {
          expect(key).toBe(PERSONAL_NETWORK_RECORD);
          records.set(owner, structuredClone(next));
        },
      ),
    ),
  );
  const forward = vi.fn(async (name: string) => ids[names.indexOf(name)] ?? null);
  const check = vi.fn(async (owner: Address, digest: Hex, signature: Hex) =>
    verifySignatureClassified(
      {
        getCode: async () => undefined,
        readContract: async () => {
          throw Error('EOA');
        },
      },
      { signer: owner, digest, signature },
    ),
  );
  const peers: Request[] = [];
  const ports = (owner: Address): Parameters<typeof handleNetwork>[2] => ({
    caller: async () => ({ ok: true, sa: owner, app: 'saltexchange' }),
    now: () => now,
    check,
    vault,
    naming: { resolveName: forward, reverseResolve: async (address) => names[ids.indexOf(address)] ?? null },
    registry: { isValid, getAttestation },
    transport: async (url, init) => {
      const req = new Request(url, init);
      peers.push(req.clone());
      return handleNetwork(req, env(new URL(req.url).origin), {
        ...ports(owner),
        caller: async () => {
          throw Error('peer has no browser session');
        },
      });
    },
  });
  function request(owner: Address, command: unknown, headers: Record<string, string> = {}) {
    return new Request(hosts[ids.indexOf(owner)] + '/network', {
      method: 'POST',
      headers: { origin, authorization: 'Bearer demo-secret', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ owner, operationId: crypto.randomUUID(), ...(command as object) }),
    });
  }
  const execute = async (owner: Address, command: unknown) => {
    const res = await handleNetwork(request(owner, command), env(hosts[ids.indexOf(owner)]!), ports(owner));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    return res.json() as Promise<View>;
  };
  return { env, ports, mandates, records, vault, keys, forward, check, request, execute, peers, isValid, getAttestation };
}

describe('Salt Exchange personal agents', () => {
  it('uses workerd-compatible fetch options and stops redirects on membership and peer requests', async () => {
    // Node permits redirect="error" but Workers throws before issuing a request.
    // Capture both real call sites and replay them using Wrangler's own local runtime.
    const p = await pilot();
    const calls: { url: string; init: RequestInit }[] = [];
    const redirect = async (url: string, init: RequestInit) => {
      calls.push({ url, init: { ...init, signal: undefined } });
      return Response.redirect('https://elsewhere.test', 307);
    };
    try {
      vi.spyOn(broker, 'verifyRelyingIdToken').mockResolvedValue({
        ok: true,
        sa: alice,
        caip: alice,
        clientId: 'saltexchange',
      });
      vi.stubGlobal('fetch', redirect);
      const env = {
        ...p.env(hosts[0]),
        BROKER_ISS: 'https://www.faithnet.me',
        DELEGATION_MANAGER: alice,
        TIMESTAMP_ENFORCER: bob,
        VALUE_ENFORCER: cara,
      };
      expect(await membership.networkMembership(env, alice, 'synthetic-token')).toBeNull();
      const response = await handleNetwork(p.request(alice, { action: 'connect', person: bob }), env, {
        ...p.ports(alice),
        transport: redirect as typeof fetch,
      });
      expect(await response.json()).toMatchObject({ pending: true });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    const urls = ['https://www.faithnet.me/connect/related-orgs', hosts[1] + '/network/peer'];
    expect(calls.map((c) => c.url)).toEqual(urls);
    const require = createRequire(import.meta.url);
    const { Miniflare } = createRequire(require.resolve('wrangler'))('miniflare');
    const visited: string[] = [];
    const local = new Miniflare({
      modules: true,
      compatibilityDate: '2026-05-18',
      compatibilityFlags: ['nodejs_compat'],
      outboundService(request: Request) {
        visited.push(request.url);
        return visited.length <= 2 ? Response.redirect('https://elsewhere.test', 307) : new Response();
      },
      script: `export default {async fetch(request) {
        const statuses = [];
        for (const {url,init} of await request.json()) {
          const response = await fetch(url, {...init, signal:AbortSignal.timeout(8000)});
          statuses.push(response.status);
        }
        return Response.json(statuses);
      }}`,
    });
    try {
      const result = await local.dispatchFetch('https://local.test', { method: 'POST', body: JSON.stringify(calls) });
      expect(await result.json()).toEqual([307, 307]);
      expect(visited).toEqual(urls);
    } finally {
      await local.dispose();
    }
  });

  it('permits only explicit cross-origin views and no credentialed CORS', async () => {
    const preflight = async (path: string, from = origin) => {
      const req = new Request(hosts[0] + path, {
        method: 'OPTIONS',
        headers: {
          origin: from,
          'access-control-request-method': path.startsWith('/presence') ? 'GET' : 'POST',
          'access-control-request-headers': 'content-type, authorization',
        },
      });
      const res = await app.fetch(req, { ESTATE_ID: 'faithnet', ALLOWED_ORIGINS: 'https://home.test' } as never);
      return res.headers;
    };
    {
      const path = '/network';
      const headers = await preflight(path);
      expect(headers.get('access-control-allow-origin')).toBe(origin);
      expect(headers.has('access-control-allow-credentials')).toBe(false);
      expect((await preflight(path, 'https://outside.test')).get('access-control-allow-origin')).toBeNull();
    }
    for (const path of ['/network/peer', '/presence/friends', '/presence/friends?view=mutual', '/presence/friends?view=relationships', '/presence/friend-requests'])
      expect((await preflight(path)).get('access-control-allow-origin')).toBeNull();
  });

  it('admits only SaltExchange at the AP3 network path and still needs an AP3 user', async () => {
    const env = { ESTATE_ID: 'ap3-estate', CHAIN_ID:'3436996', ALLOWED_ORIGINS:'https://ap3.agenticprimitives.net' };
    const runtime = 'https://ap3-estate-runtime.richardpedersen3.workers.dev';
    const request = (path = '/network', from = origin, method = 'OPTIONS') => new Request(runtime + path, {
      method, headers: { origin: from, 'access-control-request-method':'POST', 'access-control-request-headers':'authorization,content-type' },
    });
    const headers = (await app.fetch(request(), env as never)).headers;
    expect(headers.get('access-control-allow-origin')).toBe(origin);
    expect(headers.has('access-control-allow-credentials')).toBe(false);
    for (const r of [request('/network/peer'), request('/network?fake=1'), request('/network', origin + '.invalid')])
      expect((await app.fetch(r, env as never)).headers.has('access-control-allow-origin')).toBe(false);
    const post = () => request('/network', origin, 'POST');
    expect((await app.fetch(post(), env as never)).status).toBe(401);
    expect((await app.fetch(post(), {...env,CHAIN_ID:'34348'} as never)).status).toBe(403);
  });

  it('exposes only the two authorized post handlers and refuses unauthenticated browser replay', async () => {
    const env = { ESTATE_ID: 'faithnet', CHAIN_ID:'34348', NETWORK_HOST: hosts[0], ALLOWED_ORIGINS: 'https://home.test' };
    const request = (path: string) =>
      new Request(hosts[0] + path, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}',
      });
    const rejected = await app.fetch(request('/network'), env as never);
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get('access-control-allow-origin')).toBe(origin);
    expect(rejected.headers.get('cache-control')).toContain('no-store');
    expect((await app.fetch(request('/network/peer'), env as never)).status).toBe(403);
    expect((await app.fetch(request('/interactions/' + alice + '/internal.network.state'), env as never)).status).toBe(403);
  });

  it('requires exact subject, app, named membership, owner mandate, key and scope before touching the vault', async () => {
    const p = await pilot();
    const env = p.env(hosts[0]),
      ports = p.ports(alice);
    const call = (command = {}, headers = {}, change = {}, deps = {}) =>
      handleNetwork(p.request(alice, { action: 'view', ...command }, headers), { ...env, ...change }, { ...ports, ...deps });
    expect((await call({ owner: bob })).status).toBe(403);
    expect((await call({}, { origin: 'https://outside.test' })).status).toBe(403);
    expect((await call({}, { authorization: '' })).status).toBe(401);
    expect((await call({}, { cookie: 'session=test' })).status).toBe(403);
    expect((await call({}, {}, { ESTATE_ID: 'other' })).status).toBe(403);
    expect((await call({}, {}, { NETWORK_HOST: 'https://not-this-host.test' })).status).toBe(503);
    expect(
      (
        await call(
          {},
          {},
          { NETWORK_DIRECTORY: JSON.stringify([{ ...p.mandates[0], endpoint: 'https://external.test/network/peer' }]) },
        )
      ).status,
    ).toBe(403);
    expect((await call({}, {}, {}, { caller: async () => ({ ok: true, app: 'home', sa: alice }) })).status).toBe(403);
    expect((await call({}, {}, { NETWORK_DIRECTORY: '[]' })).status).toBe(403);
    const reused = [p.mandates[0], { ...p.mandates[1], publicKey: p.mandates[0].publicKey }];
    expect((await call({}, {}, { NETWORK_DIRECTORY: JSON.stringify(reused) })).status).toBe(503);
    expect((await call({}, {}, {}, { now: () => now + 86400000 })).status).toBe(403);
    expect((await call({}, {}, { NETWORK_PRIVATE_KEYS: JSON.stringify({ [alice]: p.keys[bob] }) })).status).toBe(503);
    expect(
      (await call({}, {}, { NETWORK_DIRECTORY: JSON.stringify([{ ...p.mandates[0], publicClaims: [claim] }]) })).status,
    ).toBe(403);
    p.forward.mockResolvedValueOnce(bob);
    expect((await call()).status).toBe(403);
    expect(p.vault).not.toHaveBeenCalled();
    expect((await call({ action: 'resolve', name: 'outside.me' })).status).toBe(404);
    expect(await (await call({ action: 'resolve', name: 'bob.me' })).json()).toMatchObject({ person: bob, name: 'bob.me' });
  });

  it('prompts only an already authorized owner to approve their missing personal record', async () => {
    const p = await pilot();
    const run = (owner: string) =>
      handleNetwork(p.request(alice, { action: 'view' }), p.env(hosts[0]), {
        ...p.ports(alice),
        vault: () => {
          throw new NetworkApprovalRequired(owner);
        },
      });
    const prompt = await run(alice);
    expect(prompt.status).toBe(428);
    expect(await prompt.json()).toEqual({ error: 'network_storage_approval_required' });
    expect((await run(bob)).status).toBe(503);
  });

  it('honors account signature verification and stops after revocation or an unavailable chain', async () => {
    const p = await pilot();
    const read = vi.fn(async () => '0x1626ba7e');
    const contract = { getCode: vi.fn(async () => '0x60006000' as Hex), readContract: read };
    const view = () =>
      handleNetwork(p.request(alice, { action: 'view' }), p.env(hosts[0]), {
        ...p.ports(alice),
        check: (signer, digest, signature) => verifySignatureClassified(contract, { signer, digest, signature }),
      });
    expect((await view()).status).toBe(200);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ address: alice, functionName: 'isValidSignature' }));
    read.mockResolvedValue('0xffffffff');
    expect((await view()).status).toBe(403);
    contract.getCode.mockRejectedValueOnce(Error('unavailable'));
    expect((await view()).status).toBe(403);
    expect(p.vault).toHaveBeenCalledTimes(1);
  });

  it('keeps offers local, checks both endpoints and releases only the approved attestation across two hosts', async () => {
    const p = await pilot();
    const send = p.execute;
    const profile = {
      name: 'Cara',
      discoverable: true,
      help: 'Grant writing',
      showHelp: true,
      allowIntroductions: true,
      shareAttestations: true,
      publicRefs: [claim],
    };
    await send(bob, { action: 'profile', profile: { ...profile, name: 'Bob', help: '', shareAttestations: false } });
    await send(cara, { action: 'profile', profile });
    for (const [from, to] of [
      [alice, bob],
      [bob, cara],
    ]) {
      const connect = { action: 'connect', person: to, operationId: crypto.randomUUID() };
      expect((await send(from, connect)).pending).toBe(false);
      await send(from, connect);
      const view = await send(to, { action: 'view' });
      const { attempt } = view.relationships!.find((r) => r.person === from && r.status === 'incoming')!;
      await send(to, { action: 'accept', person: from, attempt });
      for (const [owner, person] of [
        [from, to],
        [to, from],
      ])
        await send(owner, { action: 'disclosure', person, attempt, disclose: true });
    }
    const search = { action: 'search', query: 'grant', depth: 2 };
    expect((await send(alice, search)).results).toMatchObject([
      { person: cara, degree: 2, attestations: [{ label: 'Member', issuer: alice, ref: claim }] },
    ]);
    expect(p.getAttestation).toHaveBeenCalledWith(claim);
    await send(cara, { action: 'profile', profile: { ...profile, publicRefs: [] } });
    expect(JSON.stringify(await send(alice, search))).not.toContain(claim);
    await send(cara, { action: 'profile', profile });
    p.isValid.mockResolvedValue(false);
    expect(JSON.stringify(await send(alice, search))).not.toContain(claim);
    expect(p.records.get(alice)?.state.links.map((l) => l.person)).toEqual([bob]);
    expect(p.records.get(cara)?.state.links.map((l) => l.person)).toEqual([bob]);
    expect(p.peers.length).toBeGreaterThan(0);
    for (const req of p.peers) {
      expect(req.headers.has('authorization')).toBe(false);
      expect(req.headers.has('cookie')).toBe(false);
      expect(req.redirect).toBe('manual');
      expect(req.credentials).toBe('omit');
      expect(await req.text()).not.toContain('demo-secret');
    }
    const attempt = p.records.get(cara)!.state.links[0].mine!.body.attempt;
    await send(cara, { action: 'disclosure', person: bob, attempt, disclose: false });
    expect((await send(alice, search)).results).toHaveLength(0);
    expect((await send(cara, { action: 'view' })).relationships).toMatchObject([{ status: 'active' }]);
    await send(cara, { action: 'withdraw', person: bob, attempt });
    expect((await send(cara, { action: 'view' })).relationships).toMatchObject([{ status: 'withdrawn' }]);
  });

  it('refuses peer sessions and unsigned envelopes without disclosing the owner record', async () => {
    const p = await pilot();
    for (const headers of [{ authorization: 'Bearer demo-secret' }, { cookie: 'name=test' }, { origin }, {}]) {
      const req = new Request(hosts[0] + '/network/peer', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ recipient: alice, envelope: { issuer: bob } }),
      });
      const res = await handleNetwork(req, p.env(hosts[0]), p.ports(alice));
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(alice);
    }
    expect(p.records.size).toBe(0);
  });
});

describe('owner vault update boundary', () => {
  it('retries revision conflicts and rejects cross-owner or corrupt records', async () => {
    const read = async () => ({ revision: 5, state: emptyState(alice) });
    const write = vi.fn();
    const change = { op: 'commit', state: emptyState(alice), expected: 4 };
    expect(await networkState(alice, change, read, write)).toEqual({ ok: true, conflict: true });
    await expect(networkState(bob, change, read, write)).rejects.toThrow();
    await expect(networkState(alice, { ...change, state: emptyState(bob) }, read, write)).rejects.toThrow();
    await expect(networkState(alice, change, async () => undefined, write)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    const call = vi.fn(async (r: { op: string }) =>
      r.op === 'load' ? { ok: true as const, snapshot: await read() } : { ok: true as const, conflict: true },
    );
    await expect(networkVault(alice, call).update(() => 0)).rejects.toBeInstanceOf(NetworkConflict);
    expect(call).toHaveBeenCalledTimes(8);
  });
});

// The real browser uses a relying app ID token with a nonce. Exercise the
// service entry point and its distinct Home and relying app verifiers.
it('reaches the owner approval boundary with a signed Salt ID token through the HTTP router', async () => {
  const broker = await generateBrokerKeypair('ES256');
  const jwks = await publishJwks([broker as never]);
  const issuer = 'https://www.faithnet.me';
  const keyUrl = 'https://www.faithnet.me/test-network-owner-jwks';
  const token = (aud: string) =>
    mintIdToken(
      {
        sub: ('eip155:34348:' + alice) as Parameters<typeof mintIdToken>[0]['sub'],
        iss: issuer,
        aud,
        nonce: 'test-nonce',
        ttlSeconds: 600,
      },
      broker,
    );
  const valid = await token('saltexchange');
  const send = vi.fn(async (request: Request) => {
    const body = (await request.json()) as { enrollment?: { kind: string } };
    expect(body.enrollment?.kind).toBe('present');
    return Response.json({ ok: true, enabled: false });
  });
  const env = {
    ESTATE_ID: 'faithnet',
    CHAIN_ID: '34348',
    BROKER_JWKS_URL: keyUrl,
    BROKER_ISS: issuer,
    DEMO_SSO_AUD: 'demo-sso',
    AGENT_NAME_REGISTRY: alice,
    AGENT_NAME_UNIVERSAL_RESOLVER: bob,
    RPC_URL: 'https://rpc.test',
    A2A_INTERNAL_MARKER: 'test-internal-marker',
    INTERACTIONS: { idFromName: (address: string) => address, get: () => ({ fetch: send }) },
  };
  const call = (jwt: string, owner = alice) =>
    app.fetch(
      new Request('https://a2a.faithnet.io/network', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', authorization: 'Bearer ' + jwt },
        body: JSON.stringify({ action: 'view', owner }),
      }),
      env as never,
    );
  try {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === keyUrl) return Response.json(jwks);
      throw new Error('Unexpected request');
    });
    vi.spyOn(membership, 'networkMembership').mockResolvedValue({
      owner: alice,
      app: 'saltexchange',
    } as membership.MembershipWitness);
    vi.spyOn(AgentNamingClient.prototype, 'reverseResolve').mockResolvedValue('test-vetter.me');
    vi.spyOn(AgentNamingClient.prototype, 'resolveName').mockResolvedValue(accounts[0].address);
    const admitted = await call(valid);
    expect(admitted.status).toBe(428);
    expect(await admitted.json()).toEqual({ error: 'network_storage_approval_required' });
    expect(await (await call(valid, bob)).json()).toMatchObject({ code: 'network_account_mismatch' });
    expect(await (await call(await token('other'))).json()).toMatchObject({ code: 'network_account_mismatch' });
    expect((await call(valid + 'forged')).status).toBe(401);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
