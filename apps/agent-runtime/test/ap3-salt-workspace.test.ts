// Exercise the checked-in private Worker configuration with disposable custody and in-memory storage.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { isErc6492Signature, type Hex } from 'viem';
import { buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { CONTRACTS } from '@ap-home/deployments/hn-town';
import { reservedApps } from '@ap-home/shared/app-access';
import { workspaceClients, workspaceQuery, workspaceRequest, workspaceReview, workspaceToken } from '@ap-home/shared/workspace-session';
import { privateSettings } from '../src/private-agent-ap1.js';
import { pinnedEpoch } from '../src/private-agent-reader.js';
import readers from '../src/workspace-playbook-readers.json';
import { acceptInvitation, registeredWorkspaceMembership, reviewInvitation } from '../src/workspace-invitation.js';
import { membershipConsent, workspacePermissions } from '../src/workspace-registration.js';
import { APP_WORK_OPS } from '../src/app-work.js';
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
const estate = { ESTATE_ID: vars.PRIVATE_AGENT_ESTATE, BROKER_ISS: settings.issuer, CHAIN_ID: String(settings.chainId),
  DELEGATION_MANAGER: settings.manager, TIMESTAMP_ENFORCER: settings.enforcers.timestamp, VALUE_ENFORCER: CONTRACTS.valueEnforcer };
const operations = [
  'saltexchange.organizations.identity.self', 'saltexchange.organizations.browse.my-status',
  'saltexchange.organizations.submit', 'saltexchange.claims.request', 'saltexchange.initiatives.coordinate.interest',
  'saltexchange.organizations.search', 'saltexchange.loyalty.manage.follow', 'saltexchange.loyalty.discover.follow',
  'saltexchange.pledges.commit.register-crowd', 'saltexchange.organizations.join.claim',
  'saltexchange.publications.discover', 'saltexchange.publications.read', 'saltexchange.initiatives.discover',
];

it('pins the AP3 Salt workspace to addressed membership consent only, separate from personal storage', () => {
  expect(config).toMatchObject({ name: 'ap3-estate-private-agent', workers_dev: false, preview_urls: false });
  expect(settings).toMatchObject({ issuer: 'https://ap3.agenticprimitives.net', chainId: 3436996, town: 'hn-town' });
  expect(clients.filter(c => c.client_id === client_id)).toStrictEqual([{
    client_id, clientName: 'Salt Exchange', redirect_uri, workspace, governor, operations, membership: 'profile-pair-v1',
    issuer: settings.issuer, chainId: settings.chainId, town: settings.town, factory: settings.factory, epoch,
  }]);
  expect(readers.filter(r => r.issuer === settings.issuer && r.clientId === client_id)).toStrictEqual([{
    issuer: settings.issuer, chain: estate.CHAIN_ID, clientId: client_id, governor, workspace, scopes: [membershipConsent],
  }]);
  const allows = workspacePermissions(readers);
  expect(allows(estate, client_id, governor, membershipConsent, workspace)).toBe(true);
  for (const op of ['org.membership.role', 'channels.workspacePlaybook.read', ...APP_WORK_OPS]) {
    for (const principal of [workspace, governor]) expect(allows(estate, client_id, principal, op, workspace), op).toBe(false);
  }
  expect(allows(estate, client_id, governor, membershipConsent)).toBe(false);
  expect(allows(estate, 'seed-bible-reader', governor, membershipConsent, workspace)).toBe(false);
  expect(allows(estate, client_id, governor, membershipConsent, governor)).toBe(false);
  expect(allows(estate, client_id, workspace, membershipConsent, workspace)).toBe(false);
  expect(allows({ ...estate, CHAIN_ID: '34348' }, client_id, governor, membershipConsent, workspace)).toBe(false);
  expect(allows({ ...estate, BROKER_ISS: 'https://www.faithnet.me' }, client_id, governor, membershipConsent, workspace)).toBe(false);
  const apps = reservedApps.parse(JSON.parse(vars.PRIVATE_APPS!));
  expect(apps.some(a => a.client_id === client_id)).toBe(false);
  expect(apps).toContainEqual(expect.objectContaining({ client_id: 'seed-bible-reader', folder: 'seed-bible' }));
});

it.each(['email', 'google'] as const)('requires an addressed AP3 invitation and explicit %s approval before joining', async method => {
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
  expect(await review()).toBeNull();
  // Exercise the governor's actual review and acceptance with disposable
  // custody, in-memory records and a simulated governor chain check.
  const records = new Map<string, unknown>();
  const inviteKey = 'org.invite:agent:' + agent, memberKey = 'org.membership:member:' + agent;
  const expires = Math.floor(Date.now() / 1000) + 300;
  const profileRead = (resource: string) =>
    buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [resource], ops: ['read'] }]);
  const invitation = (delegate: string) => ({
    organizationKind: 'org', status: 'pending', invitedBy: f.owner, createdAt: Date.now(),
    delegation: { delegator: governor, delegate, authority: ROOT_AUTHORITY, salt: '5', signature: '0x1234',
      caveats: [profileRead('vault:org.profile'),
        { enforcer: estate.TIMESTAMP_ENFORCER, terms: encodeTimestampTerms(0, expires) },
        { enforcer: estate.VALUE_ENFORCER.toLowerCase(), terms: encodeValueTerms(0n) }] },
  });
  const authority: Parameters<typeof acceptInvitation>[0] = {
    env: estate, principal: governor, reader: f.service,
    records: async (invite, member) => [records.get(invite) ?? null, records.get(member) ?? null],
    verify: async (wire, owner) => owner === agent && wire.signature === '0x1234',
    verifyOffer: async () => false,
    write: async (key, value) => { records.set(key, value); },
  };
  f.service.workspaceInvitation = q => reviewInvitation(authority, q);
  f.service.workspaceAccept = q => acceptInvitation(authority, q);
  expect(registeredWorkspaceMembership(estate, { client_id, governor, workspace, owner: agent })).toBe(true);
  expect(await review()).toBeNull();
  records.set(inviteKey, invitation(f.owner));
  expect(await review()).toBeNull();
  records.set(inviteKey, invitation(agent));
  const details = workspaceReview.parse(await review());
  expect(details).toMatchObject({ workspace, governor, origin, owner: agent, actions: operations, membership: 'join', expires });
  const command = { op: 'approve', agent, session, request, review: details.review } as const;
  expect(await call({ iss, chainId, command })).toBeNull();
  expect(await call({ iss, chainId, command: { ...command, membership: 'renew' } })).toBeNull();
  expect(records.has(memberKey)).toBe(false);
  async function approve(review: typeof details.review, membership: 'join' | 'renew') {
    const result = await call({ iss, chainId, command: { ...command, review, membership } });
    if (!result || !('redirect' in result)) throw Error('Expected an approved callback');
    const target = new URL(result.redirect);
    expect(target.origin + target.pathname).toBe(redirect_uri);
    const exchange = workspaceQuery.parse({ iss, chainId, command: {
      op: 'token', code: target.searchParams.get('code'), code_verifier, client_id, redirect_uri,
    } });
    const approved = workspaceToken.parse(await call(exchange));
    expect(await call(exchange)).toBeNull();
    return approved;
  }
  const token = await approve(details.review, 'join');
  expect(token).toMatchObject({ active: true, owner: agent, chainId, workspace, epoch, operations, audience: client_id });
  const member = records.get(memberKey);
  expect(member).toMatchObject({ memberAgent: agent, organizationAgent: governor, admittedVia: 'invitation',
    roleAssignment: { assignedRole: 'member' } });
  const related = { op: 'related-orgs', sessionToken: token.sessionToken } as const;
  const projection = await call({ iss, chainId, command: related });
  if (!projection || !('member' in projection) || !projection.member) throw Error('Expected reciprocal grants');
  expect(projection).toMatchObject({ owner: agent, governor, session: token.session,
    member: { relationship: 'member', orgAgent: governor, status: 'active',
      memberAccessDelegation: { delegator: governor, delegate: agent } } });
  const reciprocal = projection.member.membershipDelegation;
  expect(reciprocal).toMatchObject({ delegator: agent, delegate: governor, authority: ROOT_AUTHORITY });
  expect(isErc6492Signature(reciprocal.signature as Hex)).toBe(true);
  expect(reciprocal.caveats[0]).toEqual(profileRead('vault:member.profile:' + governor));
  const renewal = workspaceReview.parse(await review());
  expect(renewal.membership).toBe('renew');
  const next = await approve(renewal.review, 'renew');
  expect(records.get(memberKey)).toBe(member);
  expect(await call({ iss, chainId, command: related })).toBeNull();
  const renewed = { ...related, sessionToken: next.sessionToken };
  expect(await call({ iss, chainId, command: renewed })).toHaveProperty('member');
  await call({ iss, chainId, command: { op: 'withdraw', agent, session, client_id } });
  expect(await call({ iss, chainId, command: renewed })).toBeNull();
  expect(records.get(memberKey)).toBe(member);
  records.delete(inviteKey);
  expect(await review()).toBeNull();
  expect(f.state.deployed).toBe(false);
});
