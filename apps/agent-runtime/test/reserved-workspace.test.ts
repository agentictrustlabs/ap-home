// Spec 455. Disposable controllers and checkpoint, real Home login, typed
// approval signatures, sealed-record interface, SQL and HTTP protocol.
import { buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { workspaceToken, workspaceReview, workspaceAuthorization } from '@ap-home/shared/workspace-session';
import { fixture, settings } from './private-agent-storage-fixture.js';
import { VAULT_SERVER_ID } from '../../home/src/lib/domain.js';
import { workspaceSession } from '../../home/server/connect/workspace-session.js';

vi.mock('../../home/src/lib/chain', () => ({ CHAIN_ID: 3432073, PERMISSIONLESS_SUBREGISTRIES: {}, CONTRACTS: {
  timestampEnforcer: '0x' + 'a'.repeat(40), valueEnforcer: '0x' + 'b'.repeat(40),
} }));
const { issuer, factory, chainId, town } = settings, epoch = 'ep_c7b8e40c8ce63342';
const address = (d: string) => '0x' + d.repeat(40);
const client = { issuer, chainId, town, factory, epoch, client_id: 'saltexchange', clientName: 'Salt',
  redirect_uri: 'https://salt.example/callback', governor: address('3'), workspace: address('4'),
  operations: ['saltexchange.organizations.search', 'saltexchange.loyalty.manage.follow'] };
const { client_id, redirect_uri, governor } = client;
const code_verifier = 'v'.repeat(50);
const request = { client_id, redirect_uri, state: 'x'.repeat(32), session_key: address('5'),
  code_challenge_method: 'S256', code_challenge: createHash('sha256').update(code_verifier).digest('base64url') };
const dbs: DatabaseSync[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.restoreAllMocks(); });
async function setup(method: 'email' | 'google' = 'email') {
  const db = new DatabaseSync(':memory:');
  dbs.push(db);
  const policy = { town, epoch, clients: JSON.stringify([client]) };
  const f = fixture(db, undefined, policy);
  const login = await f.person(f.actor, method);
  const get = vi.fn(async (_key: string): Promise<string | null> => null);
  const env = { PRIVATE_AGENT_GATE: f.gate, ALLOWED_ISSUER_HOSTS: new URL(issuer).host,
    AUTH_CODES: { get } } as never;
  const browser = { 'x-home-private': 'reserved-v1', origin: issuer,
    cookie: '__Host-ap-private=' + f.actor + '.' + login.input.session };
  const post = (op: string, body: object, headers = {} as Record<string, string>) => workspaceSession({ env,
    request: new Request(issuer + '/connect/workspace-session/' + op, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }) });
  const review = async () => workspaceReview.parse(await (await post('review', { request }, browser)).json());
  async function approved() {
    const result = await review();
    const res = await post('approve', { request, review: result.review }, browser);
    expect(res.status).toBe(200);
    const target = new URL((await res.json() as { redirect: string }).redirect);
    expect(target.origin + target.pathname).toBe(redirect_uri);
    expect(target.searchParams.get('state')).toBe(request.state);
    return { client_id, redirect_uri, code: target.searchParams.get('code'), code_verifier };
  }
  const token = async () => workspaceToken.parse(await (await post('token', await approved())).json());
  return { ...f, policy, post, review, approved, token, browser, get, login, db };
}

it.each(['email', 'google'] as const)('issues one scoped 6492-backed session for %s', async method => {
  const f = await setup(method);
  const data = await f.review();
  expect(data).toMatchObject({ workspace: client.workspace, governor, owner: f.actor,
    clientName: 'Salt', actions: client.operations, origin: 'https://salt.example' });
  const code = await f.approved();
  const failed = await f.post('token', { ...code, code_verifier: 'z'.repeat(48) });
  expect(failed.status).toBe(403);
  for (const change of [{ client_id: 'other' }, { redirect_uri: 'https://salt.example/' }])
    expect((await f.post('token', { ...code, ...change })).status).toBe(403);
  const attempts = await Promise.all([f.post('token', code), f.post('token', code)]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 403]);
  const { sessionToken, ...status } = workspaceToken.parse(await attempts.find(r => r.ok)!.json());
  expect(status).toMatchObject({ active: true, issuer, chainId, town, epoch, factory,
    origin: 'https://salt.example', audience: client_id, workspace: client.workspace, block: 120,
    owner: f.actor, operations: client.operations, sessionKey: request.session_key });
  expect(status.expiresAt - status.issuedAt).toBeLessThanOrEqual(900);
  expect(new Set([sessionToken, status.session, code.code, f.login.input.session]).size).toBe(4);
  const response = await f.post('status', { sessionToken });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(await response.json()).toMatchObject({ ...status, checkedAt: expect.any(Number) });
  const persisted = JSON.stringify(f.db.prepare('SELECT * FROM workspace_sessions').all());
  for (const value of [sessionToken, f.login.input.session, code.code!, f.actor, code_verifier]) expect(persisted).not.toContain(value);
  expect((await f.post('token', code)).status).toBe(403);
  expect((await f.post('status', { sessionToken: status.session })).status).toBe(403);
  expect((await f.post('status', { sessionToken: f.login.input.session })).status).toBe(403);
  expect((await f.post('withdraw', { client_id }, f.browser)).status).toBe(200);
  expect((await f.post('status', { sessionToken })).status).toBe(403);
});

it('binds approval to the reviewed policy, request and Home session and consumes it once', async () => {
  const f = await setup();
  const { review } = await f.review();
  const approve = (r = request, browser = f.browser) => f.post('approve', { request: r, review }, browser);
  for (const changes of [{ session_key: address('6') }, { state: 'z'.repeat(32) }, { code_challenge: 'f'.repeat(43) },
    { redirect_uri: 'https://salt.example/other' }, { operations: ['admin'] }])
    expect((await approve({ ...request, ...changes })).status).toBe(403);
  const other = await f.person(f.owner);
  expect((await approve(request, { ...f.browser, cookie: '__Host-ap-private=' + f.owner + '.' + other.input.session })).status).toBe(403);
  f.policy.clients = JSON.stringify([{ ...client, operations: ['extra'] }]);
  expect((await approve()).status).toBe(403);
  f.policy.clients = JSON.stringify([client]);
  expect((await Promise.all([approve(), approve()])).map(r => r.status).sort()).toEqual([200, 403]);
  expect((await approve()).status).toBe(403);
});

it('requires explicit policy, a private same-origin review and separate server redemption', async () => {
  const f = await setup();
  for (const headers of [{}, { ...f.browser, cookie: '' }, { ...f.browser, origin: 'https://foreign.example' },
    { ...f.browser, cookie: f.browser.cookie + '; ' + f.browser.cookie }, { ...f.browser, authorization: 'Bearer demo' },
    { ...f.browser, 'x-home-agent': f.owner }])
    expect((await f.post('review', { request }, headers)).status).toBe(403);
  for (const body of [{ request, session: f.login.input.session }, { request, op: 'approve' }, { request, agent: f.actor }])
    expect((await f.post('review', body, f.browser)).status).toBe(403);
  const code = await f.approved();
  for (const headers of [{ cookie: f.browser.cookie }, { origin: issuer }, { authorization: 'Bearer demo' }])
    expect((await f.post('token', code, headers)).status).toBe(403);
  const saved = f.policy.clients;
  for (const invalid of ['', '[]', JSON.stringify([client, client]), JSON.stringify([{ ...client, chainId: 42 }]),
    JSON.stringify([{ ...client, factory: address('9') }]), JSON.stringify([{ ...client, epoch: 'ep_aaaaaaaaaaaaaaaa' }])]) {
    f.policy.clients = invalid;
    expect((await f.post('token', code)).status).toBe(403);
    expect((await f.post('review', { request }, f.browser)).status).toBe(403);
  }
  f.policy.clients = saved;
  f.state.offset = 60;
  expect((await f.post('token', code)).status).toBe(403);
});

it.each(['deployed', 'missing-epoch', 'stale', 'logout', 'altered-proof', 'expired', 'policy-change', 'withdraw-race'] as const)(
  'fails closed on %s', async cause => {
    const f = await setup(), { sessionToken } = await f.token();
    if (cause === 'deployed') f.state.deployed = true;
    if (cause === 'expired') f.state.offset = 901;
    if (cause === 'policy-change') f.policy.clients = JSON.stringify([{ ...client, operations: ['extra'] }]);
    if (cause === 'logout') await f.login.act({ action: 'logout' });
    if (cause === 'missing-epoch' || cause === 'stale') f.service.verifyAt = async () => ({
      block: 120, checkedAt: Math.floor(Date.now() / 1000) - (cause === 'stale' ? 120 : 0),
      epoch: cause === 'stale' ? epoch : 'ep_0000000000000000',
    });
    if (cause === 'altered-proof') for (const [id, value] of f.rows) {
      const record = workspaceAuthorization.safeParse(value);
      if (record.success) f.rows.set(id, { ...record.data, wrapper: '0x1234' });
    }
    if (cause === 'withdraw-race') f.state.interrupt = () => f.db.exec('DELETE FROM workspace_sessions');
    expect((await f.post('status', { sessionToken })).status).toBe(403);
    expect((await f.post('related-orgs', { sessionToken })).status).toBe(403);
    expect(f.get).not.toHaveBeenCalled();
  });

it('releases only reciprocal evidence for one approved governor, rechecking withdrawal after lookup', async () => {
  const f = await setup(), { sessionToken } = await f.token();
  const wire = (delegator: string, delegate: string, resource = delegator === governor ? 'vault:org.profile' :
    'vault:member.profile:' + governor, until = Math.floor(Date.now() / 1000) + 300) => ({ delegator, delegate,
    authority: ROOT_AUTHORITY, salt: '1', signature: '0x1234',
    caveats: [buildVaultRecordScopeCaveat([{ server: VAULT_SERVER_ID, resources: [resource], ops: ['read'] }]),
      { enforcer: address('a'), terms: encodeTimestampTerms(0, until) },
      { enforcer: address('b'), terms: encodeValueTerms(0n) }] });
  const row = { relationship: 'member', orgAgent: governor, status: 'active',
    memberAccessDelegation: wire(governor, f.actor), membershipDelegation: wire(f.actor, governor) };
  const read = () => f.post('related-orgs', { sessionToken });
  expect((await read()).status).toBe(403);
  expect(f.get).toHaveBeenCalledWith('related:' + f.actor + ':' + governor);
  for (const change of [{ relationship: 'steward' }, { status: 'suspended' }, { membershipDelegation: null },
    { orgAgent: address('6') }, { memberAccessDelegation: wire(governor, f.owner) },
    { memberAccessDelegation: wire(governor, f.actor, 'vault:org.profile', 1) },
    { memberAccessDelegation: wire(governor, f.actor, 'vault:org.governance') },
    { membershipDelegation: wire(f.actor, governor, 'vault:member.profile:*') }]) {
    f.get.mockResolvedValueOnce(JSON.stringify({ ...row, ...change }));
    expect((await read()).status).toBe(403);
  }
  f.get.mockResolvedValueOnce(JSON.stringify({ ...row, stewardshipDelegation: 'private', orgName: 'private' }));
  expect(await (await read()).json()).toEqual({ orgs: [row] });
  f.get.mockImplementationOnce(async () => {
    await f.post('withdraw', { client_id }, f.browser);
    return JSON.stringify(row);
  });
  expect((await read()).status).toBe(403);
});

it('lists only the signed-in owner’s approval metadata, without granting access or exporting secrets', async () => {
  const f = await setup();
  const list = async () => (await f.post('list', {}, f.browser)).json();
  expect(await list()).toEqual({ owner: f.actor, grants: [] });
  await f.review();
  expect(await list()).toEqual({ owner: f.actor, grants: [] });
  const { expiresAt } = await f.token();
  const other = await f.person(f.owner);
  const second = { ...f.browser, cookie: '__Host-ap-private=' + f.owner + '.' + other.input.session };
  expect(await (await f.post('list', {}, second)).json()).toEqual({ owner: f.owner, grants: [] });
  expect((await f.post('list', { agent: f.actor }, second)).status).toBe(403);
  expect((await f.post('list', {})).status).toBe(403);
  expect((await f.post('withdraw', { client_id }, { ...second, 'x-home-agent': f.actor })).status).toBe(403);
  // Show the approved scope, never a later more permissive registration.
  f.policy.clients = JSON.stringify([{ ...client, operations: ['extra'] }]);
  expect(await list()).toEqual({ owner: f.actor, grants: [{ client_id, expires: expiresAt,
    details: { origin: 'https://salt.example', workspace: client.workspace, clientName: 'Salt', actions: client.operations } }] });
  f.rows.clear();
  expect(await list()).toEqual({ owner: f.actor, grants: [{ client_id, expires: expiresAt, details: null }] });
  expect((await f.post('withdraw', { client_id }, { ...f.browser, 'x-home-agent': f.actor })).ok).toBe(true);
  expect(await list()).toEqual({ owner: f.actor, grants: [] });
  await f.login.act({ action: 'logout' });
  expect((await f.post('list', {}, f.browser)).status).toBe(403);
});
