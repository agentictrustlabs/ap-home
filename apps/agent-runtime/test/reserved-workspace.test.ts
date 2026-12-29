// Spec 455. Disposable controllers and checkpoint, real Home login, typed
// approval signatures, sealed-record interface, SQL and HTTP protocol.
import { buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { CONTRACTS } from '@ap-home/deployments/fr-town-2';
import { isErc6492Signature, type Hex } from 'viem';
import { workspaceInvitation, type WorkspaceAcceptance } from '../src/workspace-invitation.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { workspaceToken, workspaceReview, workspaceAuthorization } from '@ap-home/shared/workspace-session';
import { fixture, settings } from './private-agent-storage-fixture.js';
import { VAULT_SERVER_ID } from '../../home/src/lib/domain.js';
import { workspaceSession } from '../../home/server/connect/workspace-session.js';

vi.mock('../../home/src/lib/chain', async () => ({ CHAIN_ID: 3432073, PERMISSIONLESS_SUBREGISTRIES: {},
  CONTRACTS: (await import('@ap-home/deployments/fr-town-2')).CONTRACTS }));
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
    const res = await post('approve', { request, review: result.review, membership: result.membership }, browser);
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
      { enforcer: CONTRACTS.timestampEnforcer.toLowerCase(), terms: encodeTimestampTerms(0, until) },
      { enforcer: CONTRACTS.valueEnforcer.toLowerCase(), terms: encodeValueTerms(0n) }] });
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

async function invited(method: 'email' | 'google' = 'email') {
  const f = await setup(method);
  f.policy.clients = JSON.stringify([{ ...client, membership: 'profile-pair-v1' }]);
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const offer = workspaceInvitation.parse({ active: false, digest: '0x' + 'f'.repeat(64), expiresAt,
    memberAccessDelegation: { delegator: governor, delegate: f.actor, authority: ROOT_AUTHORITY, salt: '5', signature: '0x1234',
      caveats: [buildVaultRecordScopeCaveat([{ server: VAULT_SERVER_ID, resources: ['vault:org.profile'], ops: ['read'] }]),
        { enforcer: CONTRACTS.timestampEnforcer, terms: encodeTimestampTerms(0, expiresAt) },
        { enforcer: CONTRACTS.valueEnforcer, terms: encodeValueTerms(0n) }] } });
  const accept = vi.fn(async (_q: WorkspaceAcceptance) => { offer.active = true; return true; });
  f.service.workspaceInvitation = async q => q.owner === f.actor && q.governor === governor && q.client_id === client_id &&
    q.workspace === client.workspace ? structuredClone(offer) : null;
  f.service.workspaceAccept = accept;
  return { ...f, offer, accept };
}

it.each(['email', 'google'] as const)('joins only on explicit %s approval and renews the narrow read', async method => {
  const f = await invited(method);
  const review = await f.review();
  expect(review).toMatchObject({ membership: 'join', governor, expires: f.offer.expiresAt });
  expect(JSON.stringify(review)).not.toContain(f.offer.digest);
  for (const membership of [undefined, 'renew', 'admin']) {
    expect((await f.post('approve', { request, review: review.review, membership }, f.browser)).status).toBe(403);
  }
  expect(f.accept).not.toHaveBeenCalled();
  const { sessionToken, expiresAt } = await f.token();
  expect(expiresAt).toBe(f.offer.expiresAt);
  expect(f.accept).toHaveBeenCalledTimes(1);
  const [{ membershipDelegation: wire, authorization }] = f.accept.mock.calls[0]!;
  expect(authorization.proof.membership).toMatchObject({ invitation: f.offer.digest, action: 'join', expires: expiresAt });
  expect(isErc6492Signature(wire.signature as Hex)).toBe(true);
  expect(wire.signature).not.toBe(authorization.wrapper);
  expect(wire).toMatchObject({ delegator: f.actor, delegate: governor, authority: ROOT_AUTHORITY });
  expect(wire.caveats[0]!.terms).toBe(buildVaultRecordScopeCaveat([{ server: VAULT_SERVER_ID,
    resources: ['vault:member.profile:' + governor], ops: ['read'] }]).terms);
  expect(await (await f.post('related-orgs', { sessionToken })).json()).toEqual({ orgs: [{
    relationship: 'member', orgAgent: governor, status: 'active',
    memberAccessDelegation: f.offer.memberAccessDelegation, membershipDelegation: wire }] });
  expect(f.get).not.toHaveBeenCalled();
  const metadata = await (await f.post('list', {}, f.browser)).json();
  expect(metadata).toMatchObject({ grants: [{ details: { governor, membership: 'join' } }] });
  const visible = JSON.stringify([metadata, f.db.prepare('SELECT * FROM workspace_sessions').all()]);
  for (const value of [wire.signature, authorization.wrapper, f.offer.digest, sessionToken]) expect(visible).not.toContain(value);
  expect((await f.review()).membership).toBe('renew');
  const next = await f.token();
  expect(f.accept.mock.calls[1]![0].authorization.proof.membership?.action).toBe('renew');
  expect(f.accept.mock.calls[1]![0].membershipDelegation.salt).not.toBe(wire.salt);
  expect((await f.post('status', { sessionToken })).status).toBe(403);
  expect((await f.post('withdraw', { client_id }, f.browser)).ok).toBe(true);
  expect((await f.post('related-orgs', { sessionToken: next.sessionToken })).status).toBe(403);
  expect(f.offer.active).toBe(true);
});

it.each(['missing', 'replaced', 'changed-relationship', 'shortened', 'wrong-member', 'withdraw-during-signature',
  'denied', 'pending', 'withdraw-during-accept'] as const)('refuses an invalid invitation before issuing a code (%s)', async reason => {
  const f = await invited();
  const { review } = await f.review();
  if (reason === 'missing') f.service.workspaceInvitation = async () => null;
  if (reason === 'replaced') f.offer.digest = ('0x' + '9'.repeat(64)) as Hex;
  if (reason === 'changed-relationship') f.offer.active = true;
  if (reason === 'shortened') f.offer.expiresAt--;
  if (reason === 'wrong-member') f.offer.memberAccessDelegation.delegate = f.owner;
  if (reason === 'withdraw-during-signature') f.state.interrupt = () => f.db.exec('DELETE FROM workspace_reviews');
  if (reason === 'denied') f.accept.mockResolvedValueOnce(false);
  if (reason === 'pending') f.accept.mockResolvedValueOnce(true);
  if (reason === 'withdraw-during-accept') f.accept.mockImplementationOnce(async () => {
    await f.post('withdraw', { client_id }, f.browser);
    f.offer.active = true;
    return true;
  });
  const attempt = await f.post('approve', { request, review, membership: 'join' }, f.browser);
  expect(attempt.status).toBe(403);
  expect(f.accept).toHaveBeenCalledTimes(['denied','pending','withdraw-during-accept'].includes(reason) ? 1 : 0);
  expect(f.db.prepare('SELECT * FROM workspace_sessions').all()).toEqual([]);
});

it.each(['dropped', 'revoked', 'replaced', 'expired', 'wrong-member', 'outage', 'withdrawal'] as const)(
  'checks current membership on exchange, status and roster lookup without fallback (%s)', async reason => {
    for (const redeem of [false, true]) {
      const f = await invited();
      const code = await f.approved();
      const token = redeem ? workspaceToken.parse(await (await f.post('token', code)).json()) : null;
      if (reason === 'dropped') f.offer.active = false;
      if (reason === 'revoked') f.service.workspaceInvitation = async () => null;
      if (reason === 'replaced') f.offer.digest = ('0x' + '9'.repeat(64)) as Hex;
      if (reason === 'expired') f.offer.expiresAt = Math.floor(Date.now() / 1000);
      if (reason === 'wrong-member') f.offer.memberAccessDelegation.delegate = f.owner;
      if (reason === 'outage') f.service.workspaceInvitation = async () => { throw Error('unavailable'); };
      if (reason === 'withdrawal') f.service.workspaceInvitation = async () => {
        await f.post('withdraw', { client_id }, f.browser);
        return f.offer;
      };
      if (token) {
        for (const op of ['status', 'related-orgs']) expect((await f.post(op, { sessionToken: token.sessionToken })).status).toBe(403);
      } else expect((await f.post('token', code)).status).toBe(403);
      expect(f.get).not.toHaveBeenCalled();
    }
  });

// Opt-in RTT experiment. Each remote boundary has one synthetic wait. SQL,
// signatures and Home HTTP handlers execute locally. Timings are diagnostic,
// never a substitute for checking live deployments, and never a CI threshold.
it.runIf(process.env.AP_WORKSPACE_TIMINGS === '20')('measures reserved Home and workspace service waits', async () => {
  const samples: Record<string, number[]> = {};
  const measure = async <T>(name: string, action: () => Promise<T>) => {
    const start = performance.now();
    const result = await action();
    (samples[name] ??= []).push(performance.now() - start);
    return result;
  };
  const rtt = 12;
  const delay = <A extends unknown[], T>(fn: (...args: A) => Promise<T>) => async (...args: A) => {
    await new Promise(resolve => setTimeout(resolve, rtt));
    return fn(...args);
  };
  for (let i = 0; i < 20; i++) {
    const f = await invited();
    const { service, vault } = f;
    service.initialSigner = delay(service.initialSigner);
    service.approve = delay(service.approve);
    service.describe = delay(service.describe);
    service.state = delay(service.state);
    // The fixture calls verify from verifyAt, so count just the inner call.
    service.verify = delay(service.verify);
    service.workspaceInvitation = delay(service.workspaceInvitation!);
    service.workspaceAccept = delay(service.workspaceAccept!);
    vault.read = delay(vault.read);
    vault.put = delay(vault.put);
    const first = await measure('enroll', () => f.person(f.owner));
    await measure('return', () => f.person(f.owner));
    expect(await measure('summary', () => first.act({ action: 'summary' }))).toMatchObject({ action: 'summary' });
    const grant = await measure('delegate', () => first.act({ action: 'delegate', delegate: f.actor, confirm: true, displayName: 'Maya' }));
    if (grant?.action !== 'delegate') throw Error('delegate failed');
    expect(await measure('read', () => f.login.act({ action: 'read', owner: f.owner, grant: grant.record.grant })))
      .toEqual({ action: 'read', displayName: 'Maya' });
    const review = await measure('review', f.review);
    const response = await measure('approve', () => f.post('approve', { request, review: review.review, membership: 'join' }, f.browser));
    const code = new URL((await response.json() as { redirect: string }).redirect).searchParams.get('code');
    const exchanged = await measure('token', () => f.post('token', { client_id, code, redirect_uri, code_verifier }));
    const { sessionToken } = workspaceToken.parse(await exchanged.json());
    for (const op of ['status', 'related-orgs']) expect((await measure(op, () => f.post(op, { sessionToken }))).status).toBe(200);
  }
  process.stdout.write('Reserved RTT trial ' + JSON.stringify({ rtt, samples }) + '\n');
}, 60_000);

it('reuses the exact pinned workspace read and a joint signature check, with no weaker retry', async () => {
  const f = await invited();
  const { sessionToken } = await f.token();
  const read = f.vault.read;
  const pair = vi.fn(async (owner: Hex, id: Hex, ref: Hex) => ({
    authorization: await read(owner, id), enrollment: await read(owner, ref),
  }));
  Object.assign(f.vault, { readWorkspace: pair });
  f.vault.read = vi.fn(async () => { throw Error('unexpected second unwrap'); });
  const verify = f.service.verifyAt!;
  f.service.verifyAt = vi.fn(async () => { throw Error('no single-proof fallback'); });
  f.service.verifyPairAt = vi.fn(async (first, second) => {
    expect(first.plan).toEqual(second.plan);
    expect(first.digest).not.toBe(second.digest);
    const [a, b] = await Promise.all([verify(first), verify(second)]);
    return a && b ? a : null;
  });
  const status = () => f.post('status', { sessionToken });
  expect((await status()).status).toBe(200);
  expect(pair).toHaveBeenCalledTimes(1);
  expect(f.service.verifyPairAt).toHaveBeenCalledTimes(1);
  const [owner, ref, enrollment] = pair.mock.calls[0]!;
  const saved = await read(owner, ref);
  expect(saved).toMatchObject({ proof: { owner: f.actor, enrollment } });
  pair.mockResolvedValueOnce({ authorization: saved, enrollment: null });
  expect((await status()).status).toBe(403);
  vi.mocked(f.service.verifyPairAt).mockResolvedValueOnce(null);
  expect((await status()).status).toBe(403);
  Object.assign(f.vault, { readWorkspace: async () => null });
  expect((await status()).status).toBe(403);
  expect(f.vault.read).not.toHaveBeenCalled();
  expect(f.service.verifyAt).not.toHaveBeenCalled();
});
