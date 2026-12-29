// Disposable membership and controller fixtures. The account RPC routes through
// the real governor object, grant checks, serialized writer and audit chain.
import { expect, it, vi } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { CONTRACTS } from '@ap-home/deployments/fr-town-2';
import { interactionsGrantScopes } from '@agenticprimitives/fabric/interactions';
import { workspaceDigest, workspaceProof } from '@ap-home/shared/workspace-session';
import { buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms,
  hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { relationshipOfferFor } from '../src/harness-run.js';
import { InteractionsDO } from '../src/interactions-do.js';
import { HomePrivateAgentAccount } from '../src/private-agent-account.js';
import { membershipDigest, membershipWire } from '../src/workspace-consent.js';
import { settings } from '../src/private-agent-ap1.js';
import { interactionsOpClass } from '../src/audit-classes.js';
import { observedActReads } from './helpers/observed-chain.js';
import { sqliteD1, withRealAudit } from './helpers/audit-store.js';

vi.mock('../src/workspace-playbook-readers.json', () => ({ default: [{
  issuer: 'https://ap1.agenticprimitives.net', chain: '3432073', clientId: 'pilot',
  workspace: '0x' + '4'.repeat(40), governor: '0x' + '3'.repeat(40), scopes: ['workspace.member.consent'],
}] }));
const verified = vi.hoisted(() => ({ verifyAt: vi.fn(), state: vi.fn() }));
vi.mock('../src/private-agent-reader.js', async original => ({
  ...await original<typeof import('../src/private-agent-reader.js')>(), createPrivateAgentReader: () => verified,
}));
const now = () => Math.floor(Date.now() / 1000);
const address = (d: string) => ('0x' + d.repeat(40)) as Hex;
const hash = (d: string) => ('0x' + d.repeat(64)) as Hex;
const owner = address('1'), governor = address('3'), workspace = address('4'), client_id = 'pilot';
const query = { owner, governor, workspace, client_id };
const { chainId, issuer, factory, manager, town, enforcers } = settings;
const epoch = CONTRACTS.deploymentEpoch;
const key = 'org.membership:member:' + owner;
const offerKey = 'org.invite:agent:' + owner;
const client = { client_id, issuer, town, factory, chainId, epoch, governor, workspace, membership: 'profile-pair-v1',
  clientName: 'Pilot', redirect_uri: 'https://pilot.example/callback', operations: ['directory.search'] };
const read = (resource: string) => buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [resource], ops: ['read'] }]);

function fixture(t: { onTestFinished(f: () => void): void }) {
  const d = sqliteD1(); t.onTestFinished(() => d.sqlite.close());
  const admissions = new Map<Hex, Hex>();
  verified.state.mockResolvedValue('undeployed');
  verified.verifyAt.mockImplementation(async ({ digest, wrapper }) => admissions.get(digest) === wrapper
    ? { block: 100, checkedAt: now(), epoch } : null);
  const env = withRealAudit({
    ESTATE_ID: 'ap1-estate', AKCS_TENANT_ID: 'ap1-estate', CHAIN_ID: String(chainId), AGENT_ACCOUNT_FACTORY: factory,
    BROKER_ISS: issuer, FEDERATED_HOME_ORIGIN: issuer, DEMO_SSO_AUD: settings.audience,
    DELEGATION_MANAGER: manager, TIMESTAMP_ENFORCER: enforcers.timestamp, VALUE_ENFORCER: CONTRACTS.valueEnforcer,
    ALLOWED_METHODS_ENFORCER: enforcers.allowedMethods, ALLOWED_TARGETS_ENFORCER: enforcers.allowedTargets,
    UNIVERSAL_SIGNATURE_VALIDATOR: address('8'), TOWN_FINALITY: {}, RPC_URL: 'https://rpc.example.test',
    INTERACTIONS: { idFromName: (id: string) => id, get: (id: string) => {
      expect(id).toBe(governor);
      return obj;
    } },
  }, d);
  const admission = { delegator: governor, delegate: owner, authority: ROOT_AUTHORITY, signature: '0x1234' as Hex, salt: 12n,
    caveats: [read('vault:org.profile'), buildCaveat(enforcers.timestamp, encodeTimestampTerms(0, now() + 3600)),
      buildCaveat(CONTRACTS.valueEnforcer as Hex, encodeValueTerms(0n))] };
  const w2 = { ...admission, salt: String(admission.salt) };
  const state = { grant: { ...w2, delegate: address('9'),
    caveats: [buildVaultRecordScopeCaveat(interactionsGrantScopes('demo-mcp', []))] } };
  const invite = { organizationKind: 'org', status: 'pending', invitedBy: address('2'), createdAt: Date.now(), delegation: w2 };
  const records = new Map<string, unknown>([[offerKey, invite]]), reads: string[] = [], writes: string[] = [];
  const storage = { get: async (k: string) => k === 'state' ? state : undefined, put: async () => {} };
  const live = { revoked: false, invalid: false, approved: '' };
  const calls: { tool: string; grant: string; records: string[] }[] = [];
  const replies = new Map<string, Response>();
  const obj: InteractionsDO = new InteractionsDO({ storage } as unknown as DurableObjectState, env as never, {
    erc1271: async (signer, digest, signature) => signer === governor && live.approved === digest && signature === '0x03',
    authorityReads: observedActReads({
      isValidSig: (signer, digest, signature) => !live.invalid && signer === governor &&
        digest === hashDelegation(admission, chainId, manager) && signature === w2.signature,
      isRevoked: () => live.revoked,
    }, env),
    async vaultTool(_grant, tool, args) {
      const id = String(args.recordType);
      if (tool === 'get_vault_record' || tool === 'get_vault_records') {
        const names = tool === 'get_vault_records' ? args.recordTypes as string[] : [id];
        reads.push(...names);
        calls.push({ tool, grant: _grant.signature, records: names });
        const response = replies.get(names.join(','));
        if (response) return response.clone();
        if (tool === 'get_vault_records') return Response.json({ ok: true, owner: governor,
          records: Object.fromEntries(names.map(k => [k, records.get(k) ?? null])) });
        return Response.json({ ok: true, data: records.get(id) ?? null });
      }
      if (tool !== 'set_vault_record') throw Error('Unexpected operation');
      writes.push(id);
      records.set(id, args.data);
      return Response.json({ ok: true });
    },
  });
  const account = Object.assign(new HomePrivateAgentAccount({} as never, env as never), { env });
  const review = () => account.workspaceInvitation(query);
  const accept = (digest: Hex, action: 'join' | 'renew' = 'join', age = 0) => {
    const expires = now() + 300;
    const plan = { address: owner, chainId, factory, factoryCalldata: '0x1234' as Hex, initializationDigest: keccak256('0x1234') };
    const proof = workspaceProof.parse({ profile: 'ap-home-workspace-consent-v1', client, owner, chainId,
      enrollment: hash('1'), homeSession: hash('2'), session: hash('3'), sessionKey: address('5'),
      method: 'email', initializationDigest: plan.initializationDigest, requestDigest: hash('4'),
      codeChallenge: 'b'.repeat(43), created: now() - age, expires,
      membership: { invitation: digest, action, expires, salt: hash(action === 'join' ? '5' : '6') } });
    const wrapper = '0x1234' as Hex, memberSignature = '0x5678' as Hex;
    admissions.set(workspaceDigest(proof), wrapper);
    admissions.set(membershipDigest(proof), memberSignature);
    return { ...query, digest, authorization: { plan, proof, wrapper, memberSignature },
      membershipDelegation: membershipWire(proof, memberSignature) };
  };
  return { account, review, accept, reads, writes, records, invite, obj, live, d, env, state, admissions, calls, replies };
}

it('reviews only one addressed live grant, and never grants membership on review', async t => {
  const f = fixture(t);
  expect(interactionsOpClass('internal.member.workspaceInvitation')).toBe('read');
  const answer = await f.review();
  expect(answer).toMatchObject({ active: false, memberAccessDelegation: { delegator: governor, delegate: owner } });
  expect(JSON.stringify(answer)).not.toContain(f.invite.invitedBy);
  expect(f.reads).toEqual([offerKey, key]);
  expect(f.writes).toEqual([]);
  for (const op of ['workspaceInvitation', 'workspaceAccept']) {
    const denied = await f.obj.fetch(new Request('https://do/interactions/' + governor + '/internal.member.' + op,
      { method: 'POST', body: JSON.stringify(query) }));
    expect(denied.status).toBe(403);
  }
  for (const change of [{ governor: owner }, { workspace: governor }, { client_id: 'unknown' }, { key }, { role: 'steward' }])
    expect(await f.account.workspaceInvitation({ ...query, ...change })).toBeNull();
  expect(f.reads).toEqual([offerKey, key]);
  expect(await f.account.workspaceInvitation({ ...query, owner: address('7') })).toBeNull();
  f.live.revoked = true; expect(await f.review()).toBeNull();
  f.live.revoked = false; f.live.invalid = true; expect(await f.review()).toBeNull();
  f.live.invalid = false; f.env.BROKER_ISS = 'https://other.example'; expect(await f.review()).toBeNull();
  expect(f.writes).toEqual([]);
});

it('uses one authorized request per review when both reads are covered and never reuses an earlier result', async t => {
  const f = fixture(t);
  const expected = { tool: 'get_vault_records', grant: f.state.grant.signature, records: [offerKey, key] };
  expect(await f.review()).toMatchObject({ active: false });
  expect(f.calls).toEqual([expected]);
  f.records.set(offerKey, { ...f.invite, status: 'declined' });
  expect(await f.review()).toBeNull();
  expect(f.calls).toEqual([expected, expected]);
  expect(f.writes).toEqual([]);
});

it('does not interpret omitted or unauthorized batch rows as absence or retry them as individual reads', async t => {
  const f = fixture(t), join = f.accept((await f.review())!.digest);
  const records = { [offerKey]: f.invite, [key]: null };
  const ok = { ok: true, owner: governor, records };
  for (const response of [Response.json({ ...ok, ok: false }), Response.json(ok, { status: 403 }),
    Response.json({ ...ok, owner }), Response.json({ ...ok, error: 'record_scope_denied' }),
    Response.json({ ...ok, records: { [offerKey]: f.invite } }),
    Response.json({ ...ok, records: { [key]: null } }), Response.json({ ...ok, records: { ...records, other: {} } }),
    new Response('invalid')]) {
    f.calls.length = 0;
    f.replies.set([offerKey, key].join(','), response);
    expect(await f.review()).toBeNull();
    expect(await f.account.workspaceAccept(join)).toBe(false);
    expect(f.calls.map(c => c.tool)).toEqual(['get_vault_records', 'get_vault_records']);
  }
  expect(f.writes).toEqual([]);
});

it('uses separate signed reads for split scopes and requires an explicit response for each', async t => {
  const f = fixture(t);
  const grants = interactionsGrantScopes('demo-mcp', []).filter(g => !g.resources.includes('vault:org.invite:*'));
  f.state.grant.caveats = [buildVaultRecordScopeCaveat(grants)];
  expect(await f.review()).toBeNull();
  expect(f.calls).toEqual([]);
  const deliveryGrant = { ...f.state.grant, signature: '0x55', caveats: [read('vault:org.invite:*')] };
  Object.assign(f.state, { deliveryGrant });
  const offer = await f.review();
  expect(offer).toMatchObject({ active: false });
  const calls = [
    { tool: 'get_vault_record', grant: deliveryGrant.signature, records: [offerKey] },
    { tool: 'get_vault_record', grant: f.state.grant.signature, records: [key] },
  ];
  expect(f.calls).toEqual(calls);
  for (const id of [offerKey, key]) {
    f.calls.length = 0;
    f.replies.clear();
    f.replies.set(id, Response.json({ ok: true }));
    expect(await f.account.workspaceAccept(f.accept(offer!.digest))).toBe(false);
    expect(f.calls).toEqual(calls);
  }
  expect(f.writes).toEqual([]);
});

it('refuses nonmember invitations, household or role offers, expiry, removal and missing authority', async t => {
  const f = fixture(t);
  for (const change of [{ status: 'removed' }, { status: 'declined' }, { status: 'accepted' }, { orgRole: {} },
    { role: 'admin' }, { kin: 'parent' }, { organizationKind: 'household' }, { expiresAt: Date.now() - 1 },
    { viaEmailInvite: true }, { delegation: { ...f.invite.delegation, delegate: address('7') } }]) {
    f.records.set(offerKey, { ...f.invite, ...change });
    expect(await f.review()).toBeNull();
  }
  f.records.set(offerKey, f.invite);
  f.state.grant.caveats = [read('vault:org.profile')];
  expect(await f.review()).toBeNull();
  expect(f.writes).toEqual([]);
});

it('records a plain membership once, permits renewal without overwriting, and honors replacement and removal', async t => {
  const f = fixture(t);
  expect(interactionsOpClass('internal.member.workspaceAccept')).toBe('authority');
  const { digest } = (await f.review())!;
  const join = f.accept(digest);
  expect(await f.account.workspaceAccept(f.accept(digest, 'renew'))).toBe(false);
  expect(await Promise.all([f.account.workspaceAccept(join), f.account.workspaceAccept(join)])).toEqual([true, true]);
  expect(f.writes).toEqual([key]);
  const record = f.records.get(key) as Record<string, unknown>;
  expect(record).toMatchObject({ type: 'ap.org.membership.v1', memberAgent: owner, organizationAgent: governor,
    admittedVia: 'invitation', roleAssignment: { assignedRole: 'member', materializedByDelegation: join.membershipDelegation } });
  expect(await f.review()).toMatchObject({ digest, active: true });
  const renew = f.accept(digest, 'renew');
  expect(await f.account.workspaceAccept(renew)).toBe(true);
  f.records.set(offerKey, { ...f.invite, createdAt: f.invite.createdAt - 1 });
  expect(await f.review()).toBeNull();
  expect(await f.account.workspaceAccept(renew)).toBe(false);
  f.records.set(offerKey, f.invite);
  for (const change of [{ endedAt: new Date().toISOString() }, { workspaceConsentDigest: hash('8') },
    { admittedAt: new Date(1).toISOString() }, { memberAgent: address('7') }]) {
    f.records.set(key, { ...record, ...change });
    expect(await f.review()).toBeNull();
    expect(await f.account.workspaceAccept(renew)).toBe(false);
  }
  expect(f.writes).toEqual([key]);
});

it('requires both signatures, a matching fresh receipt, live governor evidence and the audit chain', async t => {
  const f = fixture(t), { digest } = (await f.review())!;
  const join = f.accept(digest);
  expect(await f.account.workspaceAccept(f.accept(digest, 'join', 61))).toBe(false);
  expect(await f.account.workspaceAccept({ ...join, digest: hash('7') })).toBe(false);
  expect(await f.account.workspaceAccept({ ...join, membershipDelegation: { ...join.membershipDelegation, salt: '43' } })).toBe(false);
  for (const id of [membershipDigest(join.authorization.proof), workspaceDigest(join.authorization.proof)]) {
    const sig = f.admissions.get(id)!;
    f.admissions.delete(id);
    expect(await f.account.workspaceAccept(join)).toBe(false);
    f.admissions.set(id, sig);
  }
  f.live.revoked = true; expect(await f.account.workspaceAccept(join)).toBe(false);
  f.live.revoked = false; f.d.down = true; expect(await f.account.workspaceAccept(join)).toBe(false);
  expect(f.writes).toEqual([]);
});

it('accepts a plain addressed harness invitation with optional governor evidence, without countersigning a credential', async t => {
  const f = fixture(t);
  const issue = (to: Hex, terms?: { role: string }) => {
    const { body, digest, ...rest } = relationshipOfferFor(f.env as never, governor, to, now() - 10, terms);
    return { ...body, digest, ...rest, signatures: { object: '0x03' } };
  };
  const attach = (relationshipOffer: object) => f.records.set(offerKey, { ...f.invite, relationshipOffer });
  const plain = (await f.review())!;
  const good = issue(owner);
  attach(good);
  expect(await f.review()).toBeNull();
  f.live.approved = good.digest;
  const offered = (await f.review())!;
  expect(offered.digest).not.toBe(plain.digest);
  expect(JSON.stringify(offered)).not.toContain(good.digest);
  expect(await f.account.workspaceAccept(f.accept(plain.digest))).toBe(false);
  for (const other of [issue(address('7')), issue(owner, { role: 'steward' }), { ...good, chainId: 1 },
    { ...good, signatures: { ...good.signatures, subject: '0x03' } }, { ...good, digest: hash('8') }]) {
    attach(other);
    f.live.approved = other.digest;
    expect(await f.review()).toBeNull();
  }
  attach(good);
  f.live.approved = good.digest;
  expect(await f.review()).toEqual(offered);
  expect(await f.account.workspaceAccept(f.accept(offered.digest))).toBe(true);
  expect(f.writes).toEqual([key]);
  expect(JSON.stringify(f.records.get(key))).not.toContain(good.digest);
  expect(await f.review()).toMatchObject({ active: true, digest: offered.digest });
  f.records.set(offerKey, f.invite);
  expect(await f.review()).toBeNull();
  attach(good);
  f.live.revoked = true;
  expect(await f.review()).toBeNull();
});

it('requires both checks on one block and never retries a refused pair as individual signatures', async t => {
  const f = fixture(t), { digest } = (await f.review())!;
  const join = f.accept(digest);
  verified.verifyAt.mockResolvedValueOnce({ epoch, checkedAt: now(), block: 99 });
  expect(await f.account.workspaceAccept(join)).toBe(false);
  verified.verifyAt.mockClear();
  const pair = vi.fn().mockResolvedValue(null);
  Object.assign(verified, { verifyPairAt: pair });
  t.onTestFinished(() => { Reflect.deleteProperty(verified, 'verifyPairAt'); });
  expect(await f.account.workspaceAccept(join)).toBe(false);
  expect(verified.verifyAt).not.toHaveBeenCalled();
  const { plan, proof, wrapper, memberSignature } = join.authorization;
  const first = { purpose: 'delegation-grant' as const, plan, wrapper, digest: workspaceDigest(proof) };
  const second = { ...first, wrapper: memberSignature, digest: membershipDigest(proof) };
  expect(pair).toHaveBeenCalledExactlyOnceWith(first, second);
  expect(f.writes).toEqual([]);
  pair.mockResolvedValue({ epoch, checkedAt: now(), block: 101 });
  expect(await f.account.verifyPairAt(first, second)).toMatchObject({ block: 101, epoch });
  expect(await f.account.workspaceAccept(join)).toBe(true);
  expect(f.writes).toEqual([key]);
});
