// Exercise the checked-in private Worker configuration with disposable custody and in-memory storage.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { reservedApps } from '@ap-home/shared/app-access';
import { workspaceClients, workspaceQuery, workspaceRequest, workspaceReview, workspaceToken } from '@ap-home/shared/workspace-session';
import { privateSettings } from '../src/private-agent-ap1.js';
import { pinnedEpoch } from '../src/private-agent-reader.js';
import readers from '../src/workspace-playbook-readers.json';
import { fixture } from './private-agent-storage-fixture.js';

const config = unstable_readConfig({ config: fileURLToPath(new URL('../wrangler.private-agent-ap3.toml', import.meta.url)) });
const vars = config.vars as Record<string, string>;
const settings = privateSettings(vars.PRIVATE_AGENT_ESTATE);
const epoch = pinnedEpoch(settings.chainId)!;
const clients = workspaceClients.parse(JSON.parse(vars.PRIVATE_WORKSPACE_CLIENTS!));
const client_id = 'saltexchange', origin = 'https://saltexchange.faithnet.town';
const redirect_uri = origin + '/auth/workspace/callback';
const workspace = '0xf74f304806545766992bf6bc535314e934e0cd18';
const governor = '0xb04f585842432dde73fe6ab60c878595dfd9ef22';
const operations = [
  'saltexchange.organizations.identity.self', 'saltexchange.organizations.browse.my-status',
  'saltexchange.organizations.submit', 'saltexchange.claims.request', 'saltexchange.initiatives.coordinate.interest',
  'saltexchange.organizations.search', 'saltexchange.loyalty.manage.follow', 'saltexchange.loyalty.discover.follow',
  'saltexchange.pledges.commit.register-crowd', 'saltexchange.organizations.join.claim',
  'saltexchange.publications.discover', 'saltexchange.publications.read', 'saltexchange.initiatives.discover',
];

it('pins the AP3 Salt workspace without granting personal storage, reader scopes or membership consent', () => {
  expect(config).toMatchObject({ name: 'ap3-estate-private-agent', workers_dev: false, preview_urls: false });
  expect(settings).toMatchObject({ issuer: 'https://ap3.agenticprimitives.net', chainId: 3436996, town: 'hn-town' });
  expect(clients.filter(c => c.client_id === client_id)).toStrictEqual([{
    client_id, clientName: 'Salt Exchange', redirect_uri, workspace, governor, operations,
    issuer: settings.issuer, chainId: settings.chainId, town: settings.town, factory: settings.factory, epoch,
  }]);
  expect(readers.some(r => r.issuer === settings.issuer && r.clientId === client_id)).toBe(false);
  const apps = reservedApps.parse(JSON.parse(vars.PRIVATE_APPS!));
  expect(apps.some(a => a.client_id === client_id)).toBe(false);
  expect(apps).toContainEqual(expect.objectContaining({ client_id: 'seed-bible-reader', folder: 'seed-bible' }));
});

it.each(['email', 'google'] as const)('reviews the AP3 client and does not create membership on %s approval', async method => {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  const f = fixture(db, undefined, { town: settings.town, epoch, clients: vars.PRIVATE_WORKSPACE_CLIENTS! },
    vars.PRIVATE_APPS, settings);
  const { input: { agent, session, iss, chainId } } = await f.person(f.actor, method);
  const code_verifier = 'v'.repeat(50);
  const request = workspaceRequest.parse({ client_id, redirect_uri, session_key: '0x' + '5'.repeat(40), state: 's'.repeat(32),
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(code_verifier).digest('base64url') });
  const call = f.gate.workspace!;
  const review = (changes = {}) => call({ iss, chainId, command: {
    op: 'review', agent, session, request: { ...request, ...changes },
  } });
  expect(await review({ redirect_uri: origin + '/' })).toBeNull();
  expect(await review({ client_id: 'seed-bible-reader' })).toBeNull();
  const details = workspaceReview.parse(await review());
  expect(details).toMatchObject({ workspace, governor, origin, owner: agent, actions: operations });
  expect(details.membership).toBeUndefined();
  const command = { op: 'approve', agent, session, request, review: details.review } as const;
  expect(await call({ iss, chainId, command: { ...command, membership: 'join' } })).toBeNull();
  const result = await call({ iss, chainId, command });
  if (!result || !('redirect' in result)) throw Error('Expected an approved callback');
  const target = new URL(result.redirect);
  expect(target.origin + target.pathname).toBe(redirect_uri);
  const exchange = workspaceQuery.parse({ iss, chainId, command: {
    op: 'token', code: target.searchParams.get('code'), code_verifier, client_id, redirect_uri,
  } });
  const token = workspaceToken.parse(await call(exchange));
  expect(token).toMatchObject({ active: true, owner: agent, chainId, workspace, epoch, operations, audience: client_id });
  // Home must still find the pre-existing reciprocal grants for this exact governor.
  const related = { op: 'related-orgs', sessionToken: token.sessionToken } as const;
  expect(await call({ iss, chainId, command: related })).toStrictEqual({ owner: agent, governor, session: token.session });
  await call({ iss, chainId, command: { op: 'withdraw', agent, session, client_id } });
  expect(await call({ iss, chainId, command: related })).toBeNull();
});
