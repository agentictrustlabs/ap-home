// HOME-PORT-1. Read only through the verified steward's session. Directory listings carry no grants.
import { decodeTimestampTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { memberProfileAccessCaveats } from '../../src/lib/delegation';
import { MCP_SERVER_ID } from '../../src/lib/inbox-delivery';
import type { FnContext } from '../_lib/server-broker';
import { verifyDelegation, type IncomingDelegation } from '../_lib/verify-delegation';

type Env = FnContext['env'];
type Row = Record<string, unknown>;
const membershipKey = /^org\.membership:member:(0x[0-9a-f]{40})$/;
const object = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => typeof v === 'string' ? v.trim().slice(0, 160) : '';

/** Legacy broker and membership rows share this index. Never infer today's membership from an older grant. */
export async function legacyInboundGrant(env: Env, org: string, row: Row): Promise<boolean> {
  const wire = row.delegation as Partial<IncomingDelegation> | null;
  if (typeof row.orgAgent !== 'string' || !/^0x[0-9a-f]{40}$/i.test(row.orgAgent) ||
      typeof wire?.delegate !== 'string' || wire.delegate.toLowerCase() !== org ||
      typeof wire.delegator !== 'string' || wire.delegator.toLowerCase() !== row.orgAgent.toLowerCase()) return false;
  return verifyDelegation(env, wire as IncomingDelegation).then(result => result.ok).catch(() => false);
}

// Project exactly the fields Home signed. A membership record alone cannot authorize disclosure.
// Rebuild the expected caveats from the org and expiry to avoid forwarding a broader grant.
async function memberWire(env: Env, org: string, member: string, value: unknown): Promise<IncomingDelegation | null> {
  if (!object(value)) return null;
  const w = value as Partial<IncomingDelegation>;
  try {
    if (member === org || w.delegator?.toLowerCase() !== member || w.delegate?.toLowerCase() !== org ||
        w.authority?.toLowerCase() !== ROOT_AUTHORITY.toLowerCase() ||
        typeof w.salt !== 'string' || !/^\d{1,78}$/.test(w.salt) ||
        typeof w.signature !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(w.signature) ||
        !Array.isArray(w.caveats) || w.caveats.length !== 3) return null;
    const expiry = Number(decodeTimestampTerms(w.caveats[1]!.terms).validUntil);
    if (!Number.isSafeInteger(expiry) || expiry <= Date.now() / 1000) return null;
    const caveats = memberProfileAccessCaveats(w.delegate, MCP_SERVER_ID, expiry);
    for (const [i, expected] of caveats.entries()) {
      const given = w.caveats[i]!;
      if (given.enforcer.toLowerCase() !== expected.enforcer.toLowerCase() ||
          given.terms.toLowerCase() !== expected.terms.toLowerCase() || (given.args ?? '0x') !== '0x') return null;
    }
    const wire = { delegator: w.delegator, delegate: w.delegate, authority: ROOT_AUTHORITY, salt: w.salt, signature: w.signature, caveats };
    return (await verifyDelegation(env, wire)).ok ? wire : null;
  } catch { return null; }
}

function display(record: Row, role: Row): Row {
  const assignedRole = text(role.assignedRole);
  return {
    orgName: '', displayName: text(record.displayName), role: text(role.householdRole), kin: text(role.kinRelation),
    ...(assignedRole && assignedRole !== 'member' ? {
      orgRole: { assignedRole, roleName: text(role.roleName), roleDefinitionId: text(role.roleDefinitionId) },
    } : {}),
  };
}

export async function recoverMembershipGrants(env: Env, org: string, session: string, stewardship: IncomingDelegation) {
  const { callInteractions } = await import('../connect/channels');
  const proof = { session, stewardship };
  const list = await callInteractions(env, org, 'steward.record.list', proof);
  if (list.status !== 200 || list.body.ok !== true || !Array.isArray(list.body.records)) throw new Error('membership inventory unavailable');
  const covered = new Set<string>();
  for (const entry of list.body.records) {
    if (!object(entry) || typeof entry.record_type !== 'string') throw new Error('invalid membership inventory');
    if (!entry.record_type.startsWith('org.membership:member:')) continue;
    const member = membershipKey.exec(entry.record_type)?.[1];
    if (!member) throw new Error('invalid membership key');
    covered.add(member);
  }
  const keys = [...covered].map(member => 'org.membership:member:' + member);
  const grants: Row[] = [];
  let incomplete = false;
  // The steward operation accepts at most 64 keys. Bound concurrent chain verifications, too.
  for (let i = 0; i < keys.length; i += 64) {
    const recordTypes = keys.slice(i, i + 64);
    const batch = await callInteractions(env, org, 'steward.record.getMany', { ...proof, recordTypes });
    const records = batch.body.records;
    if (batch.status !== 200 || batch.body.ok !== true || !object(records)) throw new Error('membership records unavailable');
    for (let j = 0; j < recordTypes.length; j += 4) {
      const rows = await Promise.all(recordTypes.slice(j, j + 4).map(async key => {
        const rec = records[key];
        const member = membershipKey.exec(key)![1]!;
        if (!object(rec) || rec.type !== 'ap.org.membership.v1' || text(rec.memberAgent).toLowerCase() !== member ||
            text(rec.organizationAgent).toLowerCase() !== org) { incomplete = true; return null; }
        if (rec.endedAt != null) return null;
        const role = rec.roleAssignment;
        const delegation = object(role) && await memberWire(env, org, member, role.materializedByDelegation);
        if (!delegation) { incomplete = true; return null; }
        return { orgAgent: member, ...display(rec, role), delegation };
      }));
      for (const row of rows) if (row) grants.push(row);
    }
  }
  return { covered, grants, incomplete };
}
