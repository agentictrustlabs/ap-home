import { describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { hashTypedData, verifyHash, type Address, type Hex } from 'viem';
import { emptyState, type View } from 'ap-network';
import {
  context,
  origin,
  networkHost,
  mandateLifetime,
  challengeLifetime,
  mandateData,
} from '@ap-home/shared/network-mandate';
import { handleNetwork, handleNetworkConsent, type NetworkPorts } from '../src/personal-network.js';
import { networkEnrollment, type Challenge } from '../src/network-enrollment.js';
import { AuthorityUnavailable, GovernorWitnessUnavailable, type MembershipWitness } from '../src/network-membership.js';

const accounts = ['1', '2', '3'].map((c) => privateKeyToAccount(('0x' + c.repeat(64)) as Hex));
const ids = accounts.map((a) => a.address.toLowerCase() as Address);
const [alice, bob, cara] = ids;
const names = ['alice.me', 'bob.me', 'cara.me'];
const env = { ESTATE_ID: 'faithnet', CHAIN_ID: '34348' };
const home = 'https://www.faithnet.me';

function world() {
  let now = 1800000000000;
  const time = (ms: number) => {
    now += ms;
  };
  const named = new Set(ids),
    members = new Set(ids),
    staleSessions = new Set<Address>(),
    grants = new Set<Address>();
  const documents = new Map(ids.map((id) => [id, emptyState(id)]));
  const stores = new Map(ids.map((id) => [id, new Map<string, unknown>()]));
  const check = (address: Address, hash: Hex, signature: Hex) => verifyHash({ address, hash, signature });
  const op = async (owner: Address, cmd: Record<string, unknown>) => {
    const s = stores.get(owner)!;
    const renewal = grants.has(owner) && staleSessions.has(owner);
    const result = await networkEnrollment(
      {
        async get(key) {
          return structuredClone(s.get(key));
        },
        async put(key, value) {
          s.set(key, structuredClone(value));
        },
        async delete(key) {
          return s.delete(key);
        },
      },
      owner,
      cmd,
      check,
      grants.has(owner) && !renewal,
      ['approve', 'remove'].includes(cmd.kind as string),
      now,
    );
    return renewal ? { ...result, storageApproved: true as const } : result;
  };
  const ports = (who: Address): NetworkPorts => ({
    now: () => now,
    caller: async () => ({ ok: true, app: context, sa: who }),
    check,
    naming: {
      reverseResolve: async (id) => (named.has(id) ? names[ids.indexOf(id)]! : null),
      resolveName: async (n) => ids[names.indexOf(n)] ?? null,
    },
    personal: {
      op,
      membership: async (owner, token) =>
        token === 'salt-app' && members.has(owner)
          ? ({ owner, issuer: '0x146295f679bc52b92ce26bfdcca23bbca8de68a8', kind:'record',
               checkedAt:now, expiresAt: now + mandateLifetime, app: context, digest: '0x1234' } satisfies MembershipWitness)
          : null,
      verify: async (owner, w) => members.has(owner) && w.owner === owner && w.expiresAt > now,
    },
    vault: (owner) => ({
      async read() {
        return structuredClone(documents.get(owner as Address)!);
      },
      async update(fn) {
        const state = structuredClone(documents.get(owner as Address)!);
        const value = fn(state);
        documents.set(owner as Address, state);
        return value;
      },
    }),
    transport: async () => {
      throw Error('no peer fetches permitted');
    },
  });
  const raw = (owner: Address, cmd: unknown = { action: 'view' }, runtime = ports(owner)) =>
    handleNetwork(
      new Request(networkHost + '/network', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer salt-app', origin },
        body: JSON.stringify({ owner, operationId: crypto.randomUUID(), ...(cmd as object) }),
      }),
      env,
      runtime,
    );
  const run = async (owner: Address, cmd?: unknown) => {
    const r = await raw(owner, cmd);
    expect(r.status).toBe(200);
    return (await r.json()) as View;
  };
  const consent = (owner: Address, body?: object, from = home, query = 'app=saltexchange') =>
    handleNetworkConsent(
      new Request(networkHost + '/presence/network-consent?' + query, {
        method: body ? 'POST' : 'GET',
        headers: { origin: from, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      ports(owner),
      owner,
    );
  const prepare = async (owner: Address) => {
    expect((await raw(owner)).status).toBe(428);
    const res = await consent(owner);
    const status = (await res.json()) as { challenge: Challenge };
    expect(status).toMatchObject({ ok: true, mode: 'personal', owner, app: context, eligible: true, mandateActive: false });
    const { challenge } = status;
    expect(challenge.mandate).toMatchObject({ owner, endpoint: networkHost + '/network/peer', publicClaims: [] });
    expect(hashTypedData(mandateData(34348, challenge.mandate))).toBe(challenge.digest);
    return {
      action: 'approve',
      owner,
      digest: challenge.digest,
      signature: await accounts[ids.indexOf(owner)].sign({ hash: challenge.digest }),
    };
  };
  const activate = async (owner: Address) => {
    const body = await prepare(owner);
    expect(await (await consent(owner, body)).json()).toMatchObject({ mandateActive: true });
    grants.add(owner);
  };
  return { raw, ports, run, consent, prepare, activate, op, grants, staleSessions, members, named, time, stores, documents };
}

describe('owner-approved personal agent on the named Faithnet host', () => {
  it.each(['www.faithnet.me', 'faithnet.me'])('accepts the Next.js approval rewrite from %s for both steps', async (host) => {
    const w = world();
    expect((await w.raw(alice)).status).toBe(428);
    // Home's has:host matcher captures the host. Next prepareDestination appends it to the original query.
    const query = 'app=saltexchange&host=' + host;
    const status = await w.consent(alice, undefined, 'https://' + host, query);
    expect(status.status).toBe(200);
    const { challenge } = (await status.json()) as { challenge: Challenge };
    const approval = { action: 'approve', owner: alice, digest: challenge.digest,
      signature: await accounts[0].sign({hash:challenge.digest}) };
    expect((await w.consent(alice, approval, origin, query)).status).toBe(403);
    const accepted = await w.consent(alice, approval, 'https://' + host, query);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ mandateActive: true, enabled: false });
    expect((await w.raw(alice)).status).toBe(428);
    w.grants.add(alice);
    expect((await w.raw(alice)).status).toBe(200);
  });

  it('rejects ambiguous, unrelated or unrecognized approval arguments before reading or signing', async () => {
    const w = world();
    const approval = await w.prepare(alice);
    for (const query of [
      '', 'host=www.faithnet.me', 'app=other', 'app=saltexchange&app=saltexchange',
      'app=saltexchange&app=other', 'app=saltexchange&host=www.faithnet.me&host=www.faithnet.me',
      'app=saltexchange&host=', 'app=saltexchange&host=www.faithnet.me.example',
      'app=saltexchange&host=www.faithnet.me&extra=1', 'app=saltexchange&unknown',
    ]) {
      expect((await w.consent(alice, undefined, home, query)).status).toBe(403);
      expect((await w.consent(alice, approval, home, query)).status).toBe(403);
    }
    expect((await w.consent(alice, approval)).status).toBe(200);
  });

  it('asks the member to renew an expired vault session without losing the unexpired mandate', async () => {
    const w = world();
    await w.activate(alice);
    const keyId = (await w.op(alice,{kind:'read'})).active?.keyId;
    expect(keyId).toBeTruthy();
    w.staleSessions.add(alice);
    const pending = await w.raw(alice);
    expect(pending.status).toBe(428);
    expect(await pending.json()).toEqual({ error: 'network_storage_approval_required' });
    const status = await (await w.consent(alice)).json();
    expect(status).toMatchObject({ enabled:false, storageApproved:true, mandateActive:true, eligible:true });
    expect(status).not.toHaveProperty('challenge');
    w.staleSessions.delete(alice);
    expect(await w.run(alice)).toMatchObject({ owner:alice });
    expect((await w.op(alice,{kind:'read'})).active?.keyId).toBe(keyId);
    w.grants.delete(alice);
    expect(await (await w.consent(alice)).json()).not.toHaveProperty('storageApproved');
  });

  it('requires a name, a current Salt delegation, a fresh single-use signature and the separate storage grant', async () => {
    const w = world();
    expect(await (await w.consent(alice)).json()).toMatchObject({ eligible: false, enabled: false, mandateActive: false });
    w.members.delete(alice);
    expect((await w.raw(alice)).status).toBe(403);
    w.members.add(alice);
    w.named.delete(alice);
    expect((await w.raw(alice)).status).toBe(403);
    expect(w.stores.get(alice)?.size).toBe(0);
    w.named.add(alice);
    const body = await w.prepare(alice);
    expect((await w.consent(alice, body, origin)).status).toBe(403);
    expect((await w.consent(bob, body)).status).toBe(403);
    expect((await w.consent(alice, { ...body, signature: await accounts[1].sign({ hash: body.digest }) })).status).toBe(403);
    w.members.delete(alice);
    expect((await w.consent(alice, body)).status).toBe(403);
    w.members.add(alice);
    w.time(challengeLifetime);
    expect((await w.consent(alice, body)).status).toBe(403);
    const current = await w.prepare(alice);
    expect(current.digest).not.toBe(body.digest);
    expect(await (await w.consent(alice, current)).json()).toEqual({
      ok: true,
      mode: 'personal',
      owner: alice,
      app: context,
      eligible: true,
      enabled: false,
      mandateActive: true,
    });
    expect((await w.consent(alice, current)).status).toBe(403);
    expect((await w.raw(alice)).status).toBe(428);
    w.grants.add(alice);
    const res = await w.raw(alice);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toMatch(/salt-app|witness|privateKey|publicKey|signature/);
    expect(JSON.stringify([...w.stores.get(alice)!.values()])).not.toContain('salt-app');
    await expect(w.op(alice, { kind: 'sign', message: 'unknown domain' })).rejects.toThrow();
    await expect(w.op(alice, { kind: 'sign', message: 'ap-network/statement/v1\0{}' })).rejects.toThrow();
  });
  it('routes exact named invitations using fresh evidence without creating a relationship', async () => {
    const w = world();
    const find = { action: 'inviteTarget', name: 'bob.me' };
    expect((await w.raw(alice, find)).status).toBe(428);
    await w.activate(alice);
    const target = { owner: alice, senderName: 'alice.me', name: 'bob.me', person: bob };
    w.members.delete(bob);
    expect(await w.run(alice, find)).toEqual({ ...target, mode: 'message' });
    expect(await w.run(alice, { ...find, person: bob })).toEqual({ ...target, mode: 'message' });
    expect(w.stores.get(bob)?.size).toBe(0);
    expect((await w.raw(alice, { action: 'resolve', name: 'bob.me' })).status).toBe(404);
    expect((await w.raw(alice, { ...find, owner: bob })).status).toBe(403);
    expect((await w.raw(alice, { ...find, person: cara })).status).toBe(409);
    for (const name of ['alice.me', 'missing.me', 'bob', 12, null])
      expect((await w.raw(alice, { ...find, name })).status).toBe(404);
    w.named.delete(bob);
    expect((await w.raw(alice, find)).status).toBe(404);
    w.named.add(bob);
    w.members.add(bob);
    await w.activate(bob);
    expect(await w.run(alice, find)).toEqual({ ...target, mode: 'connect' });
    expect(w.documents.get(alice)?.links).toEqual([]);
    expect(w.documents.get(bob)?.links).toEqual([]);
    w.staleSessions.add(bob);
    expect((await w.raw(alice, find)).status).toBe(404);
    w.staleSessions.delete(bob);
    w.members.delete(bob);
    expect((await w.raw(alice, find)).status).toBe(404);
    w.members.add(bob);
    w.grants.delete(bob);
    expect((await w.raw(alice, find)).status).toBe(404);
    expect((await w.consent(bob, { action: 'remove', owner: bob })).status).toBe(200);
    expect((await w.raw(alice, find)).status).toBe(404);
  });

  it('respects both endpoints’ changes, including existing requests, withdrawal and blocks', async () => {
    const w = world();
    for (const id of [alice, bob]) await w.activate(id);
    const find = { action: 'inviteTarget', name: 'bob.me', person: bob };
    await w.run(alice, { action: 'connect', person: bob });
    expect((await w.raw(alice, find)).status).toBe(409);
    expect((await w.raw(bob, { action: 'inviteTarget', name: 'alice.me' })).status).toBe(409);
    const { attempt } = (await w.run(bob)).relationships![0]!;
    await w.run(bob, { action: 'accept', person: alice, attempt });
    expect((await w.raw(alice, find)).status).toBe(409);
    await w.run(bob, { action: 'withdraw', person: alice, attempt });
    expect(await w.run(alice, find)).toMatchObject({ mode: 'connect' });
    await w.run(bob, { action: 'block', person: alice, attempt });
    for (const [from, name] of [[alice, 'bob.me'], [bob, 'alice.me']] as const) {
      const response = await w.raw(from, { action: 'inviteTarget', name });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Network unavailable' });
    }
  });

  it('does not turn an expired enrollment into a message suggestion', async () => {
    const w = world();
    await w.activate(bob);
    w.time(mandateLifetime + 1);
    await w.activate(alice);
    w.grants.delete(bob);
    expect((await w.raw(alice, { action: 'inviteTarget', name: 'bob.me' })).status).toBe(404);
  });

  it('checks peer membership, grants and removal for direct offers and signed forwarded queries', async () => {
    const w = world();
    for (const id of ids) await w.activate(id);
    const profile = {
      name: 'Cara',
      discoverable: true,
      help: 'Grant writing',
      showHelp: true,
      allowIntroductions: true,
      shareAttestations: false,
      publicRefs: [],
    };
    await w.run(cara, { action: 'profile', profile });
    await w.run(bob, { action: 'profile', profile: { ...profile, name: 'Bob', help: '' } });
    for (const [from, to] of [
      [alice, bob],
      [bob, cara],
    ]) {
      expect((await w.run(from, { action: 'connect', person: to })).pending).toBe(false);
      const { attempt } = (await w.run(to)).relationships!.find((r) => r.person === from && r.status === 'incoming')!;
      await w.run(to, { action: 'accept', person: from, attempt });
      for (const [id, person] of [
        [from, to],
        [to, from],
      ])
        await w.run(id, { action: 'disclosure', person, attempt, disclose: true });
    }
    const query = { action: 'search', query: 'grant', depth: 2 };
    expect((await w.run(alice, query)).results).toMatchObject([{ person: cara, degree: 2 }]);
    expect(w.documents.get(alice)?.links.map((l) => l.person)).toEqual([bob]);
    w.grants.delete(bob);
    expect((await w.run(alice)).relationships![0].status).toBe('unavailable');
    w.grants.add(bob);
    w.members.delete(bob);
    expect((await w.run(alice)).relationships![0].status).toBe('unavailable');
    expect((await w.consent(bob, { action: 'remove', owner: bob })).status).toBe(200);
    w.members.add(bob);
    expect([...w.stores.get(bob)!]).toEqual([['personal-network-invites-declined:saltexchange', true]]);
    expect((await w.raw(bob)).status).toBe(428);
    expect((await w.run(alice)).relationships![0].status).toBe('unavailable');
  });
  it('requires explicit renewal and preserves only originally valid proofs across renewal', async () => {
    const w = world();
    await w.activate(alice);
    await w.activate(bob);
    await w.run(alice, { action: 'connect', person: bob });
    const attempt = (await w.run(bob)).relationships![0].attempt;
    await w.run(bob, { action: 'accept', person: alice, attempt });
    w.time(mandateLifetime);
    await w.activate(alice);
    await w.activate(bob);
    expect((await w.run(alice)).relationships![0].status).toBe('active');
    await w.run(bob, { action: 'withdraw', person: alice, attempt });
    expect((await w.run(alice)).relationships![0].status).toBe('withdrawn');
  });
});

describe('Salt networking diagnostics and share eligibility', () => {
  it('returns only an authenticated own-account stage, never service errors or account details', async () => {
    const w = world();
    const expectFailure = async (
      ports: NetworkPorts,
      expectedStatus: number,
      code: string,
      headers: Record<string, string> = {},
    ) => {
      const response = await handleNetwork(
        new Request(networkHost + '/network', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer salt-app', origin, ...headers },
          body: JSON.stringify({ owner: alice, action: 'view' }),
        }),
        env,
        ports,
      );
      expect(response.status).toBe(expectedStatus);
      expect(await response.json()).toEqual({ error: 'Network unavailable', code });
    };
    const a = w.ports(alice);
    const fail = async () => {
      throw Error('private error: ' + alice);
    };
    await expectFailure(a, 401, 'network_session_required', { authorization: '' });
    await expectFailure(a, 403, 'network_origin_denied', { origin: 'https://other.example' });
    await expectFailure(w.ports(cara), 403, 'network_account_mismatch');
    await expectFailure({ ...a, caller: async () => ({ ok: false, status: 503 }) }, 503, 'network_unavailable');
    await expectFailure({ ...a, personal: { ...a.personal!, membership: fail } }, 503, 'network_membership_unavailable');
    for (const [failure, code] of [
      [new GovernorWitnessUnavailable('grantRequired'), 'network_workspace_access_required'],
      [new GovernorWitnessUnavailable('authorityUnavailable'), 'network_authority_unavailable'],
      [new GovernorWitnessUnavailable('governorReadUnavailable'), 'network_workspace_unavailable'],
      [new AuthorityUnavailable('chain'), 'network_authority_unavailable'],
      [new AuthorityUnavailable('links'), 'network_account_links_unavailable'],
    ] as const) {
      const membership = async () => { throw failure; };
      await expectFailure({ ...a, personal: { ...a.personal!, membership } }, 503, code);
    }
    w.members.delete(alice);
    await expectFailure(a, 403, 'network_membership_required');
    w.members.add(alice);
    await expectFailure({ ...a, naming: { ...a.naming, resolveName: async () => bob } }, 403, 'network_name_required');
    await expectFailure({ ...a, naming: { ...a.naming, reverseResolve: fail } }, 503, 'network_name_unavailable');
    await expectFailure({ ...a, naming: { ...a.naming, resolveName: fail } }, 503, 'network_name_unavailable');
    await expectFailure({ ...a, personal: { ...a.personal!, op: fail } }, 503, 'network_storage_unavailable');
    await w.activate(alice);
    await expectFailure({ ...a, check: async () => false }, 403, 'network_authorization_failed');
    await expectFailure({ ...a, vault: () => ({ read: fail, update: fail }) }, 503, 'network_storage_unavailable');
  });
  it('returns only the bell owner and incoming count, without enrollment writes, peer checks on active links or delivery retries', async () => {
    const w = world();
    const query = { action: 'requestCount' };
    const ports = w.ports(alice);
    const authorization = vi.spyOn(ports.personal!, 'op');
    const count = async (expected: number) => {
      const response = await w.raw(alice, query, ports);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({ ...query, owner: alice, count: expected });
    };
    expect((await w.raw(alice, query)).status).toBe(428);
    expect(w.stores.get(alice)!.size).toBe(0);
    for (const id of ids) await w.activate(id);
    expect((await w.raw(alice, { ...query, owner: bob })).status).toBe(403);
    await count(0);
    for (const id of [bob, cara]) await w.run(id, { action: 'connect', person: alice });
    await count(2);
    expect(await w.run(bob, query)).toEqual({ ...query, owner: bob, count: 0 });
    const [first, second] = (await w.run(alice)).relationships!;
    await w.run(alice, { action: 'accept', person: bob, attempt: first.attempt });
    const state = w.documents.get(alice)!;
    state.outbox.push(state.links[0].mine!);
    const before = structuredClone(w.documents);
    w.time(3600001);
    const stores = structuredClone(w.stores);
    authorization.mockClear();
    await count(1);
    expect(authorization.mock.calls).toEqual([[alice, { kind: 'read' }], [cara, { kind: 'read' }]]);
    expect(w.documents).toEqual(before);
    expect(w.stores).toEqual(stores);
    w.members.delete(cara);
    await count(0);
    w.members.add(cara);
    await w.run(alice, { action: 'withdraw', person: cara, attempt: second.attempt });
    await count(0);
    await w.run(cara, { action: 'connect', person: alice });
    await count(1);
    const again = (await w.run(alice)).relationships!.find(r => r.person === cara)!;
    await w.run(alice, { action: 'block', person: cara, attempt: again.attempt });
    await count(0);
    w.members.delete(alice);
    expect((await w.raw(alice, query)).status).toBe(403);
    w.members.add(alice);
    w.grants.delete(alice);
    expect((await w.raw(alice, query)).status).toBe(428);
  });
  it('checks only requested direct connections, with no public profile, invitation retry, or roster read on any unrelated peer', async () => {
    const w = world();
    for (const id of ids) await w.activate(id);
    const request = async (targets: string[]) => {
      const response = await w.raw(alice, { action: 'shareAccess', targets });
      expect(response.status).toBe(200);
      return response.json();
    };
    const empty = { owner: alice, action: 'shareAccess', connections: [], coverage: 'complete' };
    expect(await request([bob])).toEqual(empty);
    await w.run(alice, { action: 'connect', person: bob });
    expect(await request([bob])).toEqual(empty);
    const attempt = (await w.run(bob)).relationships![0].attempt;
    await w.run(bob, { action: 'accept', person: alice, attempt });
    await w.run(bob, {
      action: 'profile',
      profile: { name: 'Bob', help: 'off-list help', discoverable: true, showHelp: true, allowIntroductions: true },
    });
    await w.run(alice, { action: 'connect', person: cara });
    const state = w.documents.get(alice)!;
    // A pending delivery must stay in the authenticated owner's outbox.
    state.outbox.push(state.links.find((l) => l.person === cara)!.mine!);
    const before = structuredClone(state);
    w.grants.delete(cara);
    const direct = { ...empty, connections: [{ agent: bob, name: 'bob.me' }] };
    expect(await request([bob])).toEqual(direct);
    expect(await request([cara])).toEqual({ ...empty, coverage: 'partial' });
    expect(await request([cara, bob])).toEqual({ ...direct, coverage: 'partial' });
    expect(w.documents.get(alice)).toEqual(before);
    w.named.delete(bob);
    expect(await request([bob])).toEqual({ ...empty, coverage: 'partial' });
    w.named.add(bob);
    await w.run(bob, { action: 'block', person: alice, attempt });
    expect(await request([bob])).toEqual(empty);
    w.grants.delete(alice);
    expect((await w.raw(alice, { action: 'shareAccess', targets: [bob] })).status).toBe(428);
  });
  it('validates a bounded exact target list before querying any peer', async () => {
    const w = world();
    const list = Array.from({ length: 101 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
    for (const targets of [
      undefined,
      [],
      bob,
      [alice],
      [bob, bob],
      ['bob.me'],
      [bob.toUpperCase()],
      ['0x' + '0'.repeat(40)],
      list,
    ]) {
      expect((await w.raw(alice, { action: 'shareAccess', targets })).status).toBe(400);
    }
    expect(w.stores.get(alice)?.size).toBe(0);
    await w.activate(alice);
    const response = await w.raw(alice, { action: 'shareAccess', targets: list.slice(0, 100) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ owner: alice, action: 'shareAccess', connections: [], coverage: 'complete' });
  });
});

describe('private view of existing AP connections', () => {
  it('requires two explicit choices, hides separate lifecycles and never grants sharing or discovery', async () => {
    const w = world();
    for (const id of ids) await w.activate(id);
    const ports = w.ports(alice);
    const calls: string[] = [];
    ports.existing = () => ({
      candidates: async () => [bob, cara],
      reciprocal: async (owner, peer, permitted) => {
        if (!(await permitted())) return false;
        calls.push(peer);
        return true;
      },
    });
    const view = async () => {
      const result = await handleNetwork(
        new Request(networkHost + '/network', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer salt-app', origin },
          body: JSON.stringify({ owner: alice, action: 'view' }),
        }),
        env,
        ports,
      );
      return (await result.json()) as { existingConnections?: unknown; relationships: unknown[] };
    };
    const opt = (id: Address, includeExisting: boolean) =>
      w.run(id, {
        action: 'profile',
        profile: {
          name: 'Private name',
          discoverable: false,
          help: '',
          showHelp: false,
          allowIntroductions: false,
          includeExisting,
        },
      });
    expect((await view()).existingConnections).toBeUndefined();
    await opt(alice, true);
    expect((await view()).existingConnections).toEqual([]);
    expect(calls).toEqual([]);
    await opt(bob, true);
    expect(await view()).toMatchObject({
      relationships: [],
      existingCoverage: 'partial',
      existingConnections: [{ person: bob, name: 'bob.me' }],
    });
    expect((await w.raw(alice, { action: 'shareAccess', targets: [bob] })).status).toBe(200);
    expect(await (await w.raw(alice, { action: 'shareAccess', targets: [bob] })).json()).toMatchObject({ connections: [] });
    w.members.delete(bob);
    expect((await view()).existingConnections).toEqual([]);
    w.members.add(bob);
    await opt(bob, false);
    expect((await view()).existingConnections).toEqual([]);
    await opt(bob, true);
    expect(w.documents.get(alice)?.links).toEqual([]);
    await w.run(alice, { action: 'connect', person: bob });
    expect((await view()).existingConnections).toEqual([]);
    expect((await view()).relationships).toHaveLength(1);
  });
});

it('returns the primary view on a stalled survey, stops late probes and hides incomplete results', async () => {
  const w = world();
  await w.activate(alice);
  await w.run(alice, {
    action: 'profile',
    profile: {
      name: 'Owner',
      discoverable: false,
      help: '',
      showHelp: false,
      allowIntroductions: false,
      includeExisting: true,
    },
  });
  const ports = w.ports(alice);
  const survey = Promise.withResolvers<Address[]>();
  const ready = Promise.withResolvers<void>();
  const reciprocal = vi.fn(async () => true);
  ports.existing = () => ({
    candidates: async () => {
      ready.resolve();
      return survey.promise;
    },
    reciprocal,
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const call = handleNetwork(
      new Request(networkHost + '/network', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer salt-app', origin },
        body: JSON.stringify({ owner: alice, action: 'view' }),
      }),
      env,
      ports,
    );
    await ready.promise;
    await vi.advanceTimersByTimeAsync(3000);
    const res = await call;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      owner: alice,
      relationships: [],
      existingConnections: [],
      existingCoverage: 'partial',
    });
    survey.resolve([bob, cara]);
    await vi.advanceTimersByTimeAsync(50);
    expect(reciprocal).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
