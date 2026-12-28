// Spec 470. Exercise Home's private entrypoint, its real DO grant and audit path, and the scope of its
// record ports. The separate delivery tests cover the approval, consent, credential and holder protocol.
import { afterEach, expect, it, vi } from 'vitest';
import { buildVaultRecordScopeCaveat, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { HomeMembershipDelivery, HomeMembershipChurchVault } from '../src/index.js';
import { InteractionsDO, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { membershipRecordKey } from '../src/org-membership-record.js';
import { runMembershipDelivery, type MembershipDeliveryPorts } from '../src/organization-member-delivery.js';
import { deliverHomeMembership, type OrganizationMemberHomeEnv } from '../src/organization-member-home.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { organizationRequestKey } from '../src/organization-member-request.js';
import { realChainEnv } from './helpers/audit-store.js';

vi.mock('../src/organization-member-delivery.js', () => ({ runMembershipDelivery: vi.fn() }));
const run = vi.mocked(runMembershipDelivery);
afterEach(() => { run.mockReset(); vi.restoreAllMocks(); });

const org = '0x' + 'a'.repeat(40), member = '0x' + 'b'.repeat(40), other = '0x' + 'c'.repeat(40);
const chainId = 34348, profile = 'ap-account-v1';
const scope = membershipScope(chainId, org, member, profile);
const job = { reservation: accountDigest({ test: 'reservation' }), bindingDigest: accountDigest({ test: 'binding' }), agreementDigest: accountDigest({ test: 'agreement' }) };
const pilot = {
  type: 'ap.organization-member-pilot.v1', org, chainId, profile, agreementDigest: job.agreementDigest,
  definitionDigest: accountDigest({ test: 'definition' }), policyDigest: accountDigest({ test: 'policy' }), termsContext: 'urn:test',
  maxHeadAgeSeconds: 60, maxAnchorDelaySeconds: 60, participants: [accountDigest(scope)], validFrom: 10, validUntil: 4102444800,
};
const receipt = {
  type: 'ap.issuance.v1', digest: accountDigest({ test: 'secured' }), credentialType: 'OrganizationMember', issuer: scope.issuer,
  profile, issuedTo: member, issuedAt: '2026-12-28T01:02:03Z', reservation: job.reservation,
};
const requestKey = organizationRequestKey(profile, member), rosterKey = membershipRecordKey(member);
const receiptKey = 'credential.issued:' + receipt.digest;
const setting = (): OrganizationMemberHomeEnv & { CHAIN_ID: string } => ({
  CHAIN_ID: String(chainId), ORGANIZATION_MEMBER_AUTO_DELIVERY: 'enabled', ORGANIZATION_MEMBER_PILOT: JSON.stringify(pilot),
  ORGANIZATION_MEMBER_DELIVERY_SOURCE: { release: vi.fn(), current: vi.fn() }, ORGANIZATION_MEMBER_HOLDER: {} as never,
});

it('requires an explicit switch, separate providers and an unexpired pilot on the pinned chain before lookup', async () => {
  const call = vi.fn(), env = setting();
  for (const override of [
    { ORGANIZATION_MEMBER_AUTO_DELIVERY: 'true' }, { ORGANIZATION_MEMBER_PILOT: 'bad' },
    { ORGANIZATION_MEMBER_DELIVERY_SOURCE: undefined }, { ORGANIZATION_MEMBER_HOLDER: undefined },
    { ORGANIZATION_MEMBER_HOLDER: env.ORGANIZATION_MEMBER_DELIVERY_SOURCE as never }, { CHAIN_ID: '10' },
  ]) expect(await deliverHomeMembership({ ...env, ...override }, job, call)).toBe('refused');
  for (const at of [9, pilot.validUntil]) expect(await deliverHomeMembership(env, job, call, () => at)).toBe('refused');
  for (const ref of [null, { ...job, member }, { ...job, agreementDigest: receipt.digest }, { ...job, reservation: 'invalid' }])
    expect(await deliverHomeMembership(env, ref, call)).toBe('refused');
  expect(run).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
});

it('allows only this church’s pilot request, roster and exact issuance receipt', async () => {
  const call = vi.fn();
  run.mockImplementationOnce(async (_job, p) => {
    for (const [owner, key] of [[other, requestKey], [org, membershipRecordKey(other)], [org, 'credential.received:organization:' + profile + ':' + receipt.digest]] as const)
      expect(await p.readSubjectRecord(owner, key)).toBeNull();
    for (const [owner, key, body, operation] of [
      [member, receiptKey, receipt, job.reservation], [org, rosterKey, receipt, job.reservation],
      [org, receiptKey, { ...receipt, issuedTo: other }, job.reservation], [org, receiptKey, receipt, job.bindingDigest],
      [org, receiptKey, { ...receipt, opening: 'secret' }, job.reservation],
    ] as const) expect(await p.writeSubjectRecord(owner, key, body, operation)).toEqual({ ok: false });
    return 'refused';
  });
  expect(await deliverHomeMembership(setting(), job, call)).toBe('refused');
  expect(call).not.toHaveBeenCalled();
});

const write = (p: MembershipDeliveryPorts) => p.writeSubjectRecord(org, receiptKey, receipt, job.reservation);
it('withholds success on missing audit, wrong key and uncertain writes, without disclosing service errors', async () => {
  run.mockImplementation(async (_job, p) => (await write(p)).ok ? 'delivered' : 'refused');
  for (const response of [
    { ok: true, recordType: receiptKey, auditUnrecorded: true }, { ok: true, recordType: requestKey }, {},
  ]) {
    const call = vi.fn().mockResolvedValueOnce({ ok: true, recordType: receiptKey, data: null }).mockResolvedValueOnce(response);
    expect(await deliverHomeMembership(setting(), job, call)).toBe('retry');
  }
  const outage = vi.fn().mockRejectedValue(Error('private service failure ' + member));
  expect(await deliverHomeMembership(setting(), job, outage)).toBe('retry');
});

async function church() {
  const audit = await realChainEnv();
  const rows = new Map<string, unknown>([[requestKey, { requested: true }], [rosterKey, { active: true }]]);
  const grant = (scope: boolean) => {
    const resources = [...REQUIRED_SCOPES, 'vault:credential.request:*', ...(scope ? ['vault:credential.issued:*'] : [])];
    const cav = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources, ops: ['read', 'write'] }] as never);
    return { delegator: org, delegate: other, authority: ROOT_AUTHORITY,
      caveats: [{ enforcer: cav.enforcer, terms: cav.terms, args: '0x' }], salt: '0', signature: '0x' };
  };
  const opts = { grant: true, scope: true, loseAck: false, malformed: '', trouble: false, writes: 0 };
  const env = { ...setting(), ...audit.env };
  const principal = new InteractionsDO({
    id: { name: org },
    storage: { get: async (key: string) => key === 'state' && opts.grant ? { grant: grant(opts.scope) } : undefined,
      put: vi.fn(), list: async () => new Map() },
  } as never, env as never, {
    async erc1271() { return true; },
    async vaultTool(_grant, tool, args) {
      if (tool === opts.malformed) return Response.json({});
      if (opts.trouble) throw Error('private upstream error ' + member);
      const { recordType, data } = args as { recordType: string; data?: unknown };
      if (tool === 'get_vault_record') return Response.json({ ok: true, data: rows.get(recordType) ?? null });
      if (tool !== 'set_vault_record' || rows.has(recordType)) return Response.json({ ok: false });
      rows.set(recordType, data);
      opts.writes++;
      if (opts.loseAck) throw Error('lost acknowledgement ' + receiptKey);
      return Response.json({ ok: true });
    },
  });
  const INTERACTIONS = { idFromName: (name: string) => name, get: (name: string) => {
    if (name !== org) throw Error('wrong owner');
    return principal;
  } };
  // Use the Worker's actual internal transport and a real chained audit store behind the test WorkerEntrypoint.
  const worker = Object.assign(Object.create(HomeMembershipDelivery.prototype), { env: { ...env, INTERACTIONS } }) as HomeMembershipDelivery;
  const vault = Object.assign(Object.create(HomeMembershipChurchVault.prototype), { env: { ...env, INTERACTIONS } }) as HomeMembershipChurchVault;
  return { rows, opts, audit, deliver: () => worker.deliver(job), vault };
}

it('reconciles lost receipt acknowledgments without a second write, rejects conflicts and checks the current grant', async () => {
  const { rows, opts, audit, deliver } = await church();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  run.mockImplementation(async (_job, p) => {
    if (!(await p.readSubjectRecord(org, requestKey)) || !(await p.readSubjectRecord(org, rosterKey))) return 'refused';
    return (await write(p)).ok ? 'delivered' : 'refused';
  });
  opts.malformed = 'get_vault_record';
  expect(await deliver()).toBe('retry');
  opts.malformed = 'set_vault_record';
  expect(await deliver()).toBe('retry');
  opts.malformed = '';
  opts.trouble = true;
  expect(await deliver()).toBe('retry');
  opts.trouble = false;
  audit.d.down = true;
  expect(await deliver()).toBe('retry');
  expect(opts.writes).toBe(0);
  audit.d.down = false;
  opts.loseAck = true;
  expect(await deliver()).toBe('retry');
  expect(rows.get(receiptKey)).toEqual(receipt);
  opts.loseAck = false;
  opts.grant = false;
  expect(await deliver()).toBe('retry');
  opts.grant = true;
  opts.scope = false;
  expect(await deliver()).toBe('retry');
  opts.scope = true;
  audit.d.down = true;
  expect(await deliver()).toBe('retry');
  audit.d.down = false;
  expect(await deliver()).toBe('delivered');
  rows.set(receiptKey, { ...receipt, issuedTo: other });
  expect(await deliver()).toBe('refused');
  expect(opts.writes).toBe(1);
  expect(audit.actions()).toContain('interactions.op.begin');
  expect(audit.actions()).toContain('interactions.op.done');
  expect(JSON.stringify(audit.rows())).toContain('internal.coordination.vaultWrite');
  expect(JSON.stringify(audit.rows())).not.toContain(member);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private upstream|credential\.issued|credential\.request|org\.membership/);
  audit.d.sqlite.close();
});

it('requires a fresh read of a successful create and reuses that receipt on a second attempt', async () => {
  const { rows, opts, audit, deliver } = await church();
  run.mockImplementation(async (_job, p) => (await write(p)).ok ? 'delivered' : 'refused');
  expect(await deliver()).toBe('delivered');
  expect(await deliver()).toBe('delivered');
  expect(rows.get(receiptKey)).toEqual(receipt);
  expect(opts.writes).toBe(1);
  expect(audit.actions().filter(a => a === 'interactions.op.done')).toHaveLength(4);
  audit.d.sqlite.close();
});

it('reveals only the pinned member request and minimal roster evidence with an active audited grant', async () => {
  const { rows, opts, audit, vault } = await church();
  const note = { type: 'ap.org.membership.v1', organizationAgent: org, memberAgent: member, admittedAt: receipt.issuedAt };
  rows.set(rosterKey, { ...note, displayName: 'private name', roleAssignment: { assignedRole: 'private role' } });
  const request = { type: 'ap.organization-member-request.v1', org, member, accountProfile: profile, requestDigest: job.bindingDigest };
  rows.set(requestKey, request);
  expect(await vault.readRecord(other, rosterKey)).toBeNull();
  expect(await vault.readRecord(org, receiptKey)).toBeNull();
  expect(await vault.readRecord(org, membershipRecordKey(other))).toBeNull();
  expect(await vault.readRecord(org, rosterKey)).toEqual(note);
  expect(await vault.readRecord(org, requestKey)).toEqual(request);
  rows.set(rosterKey, { ...note, endedAt: receipt.issuedAt });
  expect(await vault.readRecord(org, rosterKey)).toBeNull();
  audit.d.down = true;
  expect(await vault.readRecord(org, requestKey)).toBeNull();
  audit.d.down = false;
  opts.grant = false;
  expect(await vault.readRecord(org, requestKey)).toBeNull();
  expect(opts.writes).toEqual(0);
  expect(JSON.stringify(audit.rows())).not.toContain(member);
  audit.d.sqlite.close();
});
