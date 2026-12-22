import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { memberProfileAccessCaveats } from '../../src/lib/delegation';
import { MCP_SERVER_ID } from '../../src/lib/inbox-delivery';
import { onRequestGet } from './received-delegations';

const addr = (i: number): `0x${string}` => `0x${i.toString(16).padStart(40, '0')}`;
const person = addr(1), org = addr(2), member = addr(3), other = addr(4);
const stewardship = { delegator: org, delegate: person, signature: 'fixture-steward' };
const key = (sa: string) => 'org.membership:member:' + sa;
const fixture = vi.hoisted(() => ({ call: vi.fn(), verify: vi.fn(), steward: vi.fn() }));
vi.mock('../_lib/server-broker', () => ({ getServer: async () => ({ jwks: {} }), ownIssuer: () => 'https://home.test' }));
vi.mock('@agenticprimitives/connect', () => ({ importJwks: async () => [] }));
vi.mock('../_lib/home-session', () => ({ verifySession: async () => ({ ok: true, session: { sub: person } }) }));
vi.mock('../lib/relationships-doc', () => ({ readRelationshipsDoc: async () => ({
  orgs: {
    [org]: { relationship: 'steward', orgName: 'Team', delegations: [{ signature: 'wrong' }, stewardship] },
    [other]: { relationship: 'steward', delegations: [stewardship] },
  },
}) }));
vi.mock('../_lib/verify-stewardship', () => ({ verifyStewardship: fixture.steward }));
vi.mock('../_lib/verify-delegation', () => ({ verifyDelegation: fixture.verify }));
vi.mock('./channels', () => ({ callInteractions: fixture.call }));

const expiry = Math.floor(Date.now() / 1000) + 600;
const wire = {
  delegator: member, delegate: org, authority: ROOT_AUTHORITY,
  caveats: memberProfileAccessCaveats(org, MCP_SERVER_ID, expiry), signature: '0x03', salt: '1',
};
const record = {
  type: 'ap.org.membership.v1', memberAgent: member, organizationAgent: org, displayName: 'Member',
  roleAssignment: { assignedRole: 'helper', materializedByDelegation: { ...wire, unrelated: 'omit-this' } },
  privateField: 'omit-this',
};
let records: Record<string, unknown>;
const cache = new Map<string, string>();
const env = {
  A2A_CUSTODY_URL: 'https://runtime.invalid',
  AUTH_CODES: { get: async (key: string) => cache.get(key) ?? null, put: vi.fn() },
};
async function read(settings = env) {
  const request = new Request('https://home.test/connect/received-delegations', { headers: { authorization: 'Bearer session-fixture' } });
  const response = await onRequestGet({ request, env: settings } as never);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const body = await response.json();
  expect(JSON.stringify(body)).not.toMatch(/session-fixture|omit-this|fixture-steward|backend detail/);
  expect(env.AUTH_CODES.put).not.toHaveBeenCalled();
  return body;
}
beforeEach(() => {
  vi.resetAllMocks();
  cache.clear();
  records = { [key(member)]: record };
  fixture.verify.mockResolvedValue({ ok: true });
  fixture.steward.mockImplementation(async (_env, target, actor, proof) => target === org && actor === person && proof === stewardship);
  fixture.call.mockImplementation(async (_env, target, op, payload) => {
    expect(target).toBe(org);
    expect(payload).toMatchObject({ session: 'session-fixture', stewardship });
    if (op === 'steward.record.list') return { status: 200, body: { ok: true, records: [
      ...Object.keys(records).map(record_type => ({ record_type })), { record_type: 'directory.data' },
    ] } };
    expect(op).toBe('steward.record.getMany');
    expect(payload.recordTypes).not.toContain('directory.data');
    return { status: 200, body: { ok: true, records } };
  });
});

describe('private member grant recovery on a second Home', () => {
  it('recovers only the verified organization and signed grant with no Home cache', async () => {
    expect(await read()).toMatchObject({ received: [{
      viaOrg: org, viaOrgName: 'Team', orgAgent: member, displayName: 'Member',
      orgRole: { assignedRole: 'helper' }, delegation: wire,
    }] });
    expect(fixture.verify).toHaveBeenCalledWith(env, wire);
    expect(fixture.call).toHaveBeenCalledTimes(2);
  });

  it('does not ask for data without current stewardship', async () => {
    fixture.steward.mockResolvedValue(false);
    expect(await read()).toEqual({ received: [] });
    expect(fixture.call).not.toHaveBeenCalled();
  });

  it('an ended or missing record and a misbound member or wire all shadow a stale cache row', async () => {
    cache.set('delegated-idx:' + org, JSON.stringify([{ orgAgent: member, delegation: wire }]));
    for (const value of [
      { ...record, endedAt: '2026-01-01' }, null,
      { ...record, memberAgent: other }, { ...record, organizationAgent: other },
      ...[{ delegate: other }, { delegator: other }, { authority: '0x01' },
        { caveats: memberProfileAccessCaveats(other, MCP_SERVER_ID, expiry) },
        { caveats: memberProfileAccessCaveats(org, MCP_SERVER_ID, 1) },
      ].map(change => ({ ...record, roleAssignment: { materializedByDelegation: { ...wire, ...change } } })),
    ]) {
      records[key(member)] = value;
      expect(await read()).toMatchObject({ received: [] });
    }
    expect(fixture.verify).not.toHaveBeenCalled();
  });

  it('refuses revoked and unreadable member grants, including the older cached copy', async () => {
    cache.set('delegated-idx:' + org, JSON.stringify([{ orgAgent: member, delegation: wire }]));
    fixture.verify.mockResolvedValueOnce({ ok: false }).mockRejectedValueOnce(new Error('backend detail'));
    for (let i = 0; i < 2; i++) expect(await read()).toEqual({ received: [], incomplete: true });
  });

  it('a denied inventory or failed batch cannot silently return the old cache', async () => {
    cache.set('delegated-idx:' + org, JSON.stringify([{ orgAgent: member, delegation: wire }]));
    fixture.call.mockResolvedValueOnce({ status: 403, body: { ok: false } });
    expect(await read()).toEqual({ received: [], incomplete: true });
    fixture.call.mockResolvedValueOnce({ status: 200, body: { ok: true, records: [{ record_type: key(member) }] } })
      .mockRejectedValueOnce(new Error('backend detail'));
    expect(await read()).toEqual({ received: [], incomplete: true });
  });

  it('keeps legacy grants distinct, rechecks direction and liveness, and withholds wires without a runtime', async () => {
    records = {};
    cache.set('delegated-idx:' + org, JSON.stringify([
      { orgAgent: member, delegation: wire, viaOrg: other, unrelated: 'omit-this' },
      { orgAgent: other, delegation: wire },
      { orgAgent: person, delegation: { ...wire, delegator: person, delegate: other } },
    ]));
    expect(await read()).toEqual({ received: [{ viaOrg: org, viaOrgName: 'Team', orgAgent: member, delegation: wire }], incomplete: true });
    expect(fixture.verify).toHaveBeenCalledOnce();
    fixture.verify.mockResolvedValue({ ok: false });
    expect(await read()).toEqual({ received: [], incomplete: true });
    const display = await read({ ...env, A2A_CUSTODY_URL: '' });
    expect(display.incomplete).toBe(true);
    expect(JSON.stringify(display)).not.toContain('delegation');
  });

  it('a broken legacy cache does not suppress a recovered private record', async () => {
    cache.set('delegated-idx:' + org, 'backend detail');
    expect(await read()).toMatchObject({ received: [{ orgAgent: member, delegation: wire }], incomplete: true });
  });

  it('batches at 64 and projects only requested records even when the backend returns extra rows', async () => {
    for (let i = 10; i < 74; i++) records[key(addr(i))] = { ...record, memberAgent: addr(i), endedAt: '2026-01-01' };
    expect(await read()).toMatchObject({ received: [{ orgAgent: member }] });
    expect(fixture.call.mock.calls.slice(1).map(c => c[3].recordTypes.length)).toEqual([64, 1]);
    expect(fixture.verify).toHaveBeenCalledOnce();
  });
});
