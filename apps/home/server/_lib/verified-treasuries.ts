// The person can edit their tree. Its rows are candidates only. Each treasury
// must have signed current oversight to its parent. For an organization the
// parent must in turn have signed current oversight to this person.
import { AgentNamingClient } from '@agenticprimitives/agent-naming';
import type { Address } from 'viem';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import type { FnContext } from './server-broker';
import { isMarkedMember, verifiedStewardship } from './steward-record';
import { verifyStewardship } from './verify-stewardship';
import type { IncomingDelegation } from './verify-delegation';

interface Link {
  orgAgent: string;
  kind: string;
  parent?: string;
  status?: string;
  relationship?: string;
  stewardshipDelegation?: IncomingDelegation;
}
type TreasuryRow = { treasury: string; parent: string; kind: 'person-treasury' | 'org-treasury' };
function address(v: unknown) {
  return typeof v === 'string' && /^0x[0-9a-f]{40}$/i.test(v) && !/^0x0{40}$/i.test(v) ? v.toLowerCase() : '';
}

export async function verifiedTreasuries(env: FnContext['env'], person: string): Promise<TreasuryRow[]> {
  const kv = env.AUTH_CODES;
  const ids = JSON.parse(await kv.get('related-idx:' + person) ?? '[]') as unknown[];
  const links = new Map<string,Link>();
  const naming = new AgentNamingClient({
    registry: CONTRACTS.agentNameRegistry, universalResolver: CONTRACTS.agentNameUniversalResolver,
    profileResolver: CONTRACTS.agentProfileResolver, chainId: CHAIN_ID, rpcUrl: env.RPC_URL || DEFAULT_RPC_URL,
  });
  const readType = (agent: string) => naming.readDerivedType(agent as Address);
  await Promise.all([...new Set(ids.map(address))].filter(Boolean).map(async id => {
    const link = JSON.parse(await kv.get('related:' + person + ':' + id) ?? 'null') as Link | null;
    if (!link || address(link.orgAgent) !== id || id === person ||
        (link.status !== undefined && link.status !== 'active') ||
        (link.relationship !== undefined && link.relationship !== 'steward')) return;
    links.set(id,link);
  }));
  const rows = await Promise.all([...links].map(async ([treasury, link]): Promise<TreasuryRow | null> => {
    const {kind} = link, parent = address(link.parent);
    if (!parent || parent === treasury || (kind !== 'person-treasury' && kind !== 'org-treasury')) return null;
    if (kind === 'person-treasury' ? parent !== person : parent === person || links.get(parent)?.kind !== 'org') return null;
    if (await isMarkedMember(kv,person,treasury)) return null;
    if (!await verifyStewardship(env,treasury,parent,link.stewardshipDelegation)) return null;
    if (kind === 'org-treasury' && !(await verifiedStewardship(env,person,parent))) return null;
    // Older nameless agents can return an undeclared type after a successful
    // read. A conflicting type or a failed RPC must never be accepted.
    const [type, owner] = await Promise.all([readType(treasury),readType(parent)]);
    if (type.agentType !== null && type.agentType !== 'treasury') return null;
    if (type.agentKind && type.agentKind !== 'service') return null;
    if (type.serviceRole && type.serviceRole !== 'treasury') return null;
    const parentKind = kind === 'person-treasury' ? 'person' : 'org';
    if (owner.agentType !== null && owner.agentType !== parentKind) return null;
    if (owner.agentKind && owner.agentKind !== parentKind) return null;
    return {treasury, parent, kind};
  }));
  const verified = rows.filter((r): r is TreasuryRow => r !== null);
  // A parent with two verified accounts has no unambiguous default.
  return verified.filter(row => verified.filter(r => r.parent === row.parent).length === 1);
}
