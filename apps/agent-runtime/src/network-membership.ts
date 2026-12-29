// A service-side proof of admission for the Salt Exchange pilot. Neither the person's
// roster nor a grant to act as the person is sent to a peer. Keep witnesses inside the
// owner's protected object and check the live authority again on every peer request.
import { delegationOfWire, verifyDelegationWire, type DelegationWireLike } from '@agenticprimitives/a2a';
import {
  ROOT_AUTHORITY, VAULT_RECORD_SCOPE_ENFORCER, decodeTimestampTerms, decodeVaultRecordScopeTerms,
  hashDelegation, vaultRecordScopeAllows,
} from '@agenticprimitives/delegation';
import { oversightContractsFromEnv } from '@ap-home/shared';
import { actReadsOf, observedWireChecks, isConfirmedEvidence, type AuthorityEnv } from '@ap-home/shared/authority-observations';
import { oversightShapeCheck } from '@ap-home/shared/oversight-check';
import { context, mandateLifetime, networkSite, type NetworkSite } from '@ap-home/shared/network-mandate';
import { concatHex, keccak256, type Address, type Hex } from 'viem';
import { internalHeaders, type InternalMarkerEnv } from './internal-marker.js';
import { verifyRelyingIdToken } from './custody-oidc.js';
import { enforcersFromEnv } from './org-wire.js';
import { vaultServerId } from './vault-server-id.js';

export const NETWORK_MEMBER_OP = 'internal.member.networkWitness';
export class AuthorityUnavailable extends Error {
  constructor(readonly source: 'session' | 'links' | 'chain' = 'chain') { super('Network membership verification unavailable'); }
}

export type NetworkMembershipEnv = AuthorityEnv & InternalMarkerEnv & Parameters<typeof oversightContractsFromEnv>[0] & {
  INTERACTIONS?: DurableObjectNamespace;
  BROKER_ISS?: string; BROKER_JWKS_URL?: string; VAULT_SERVER_ID?: string;
};
type Kind = 'member' | 'steward';
interface Observation {
  app: typeof context;
  owner: Address;
  issuer: Address;
  checkedAt: number;
  expiresAt: number;
  digest: Hex;
}
interface GrantWitness extends Observation {
  kind: Kind;
  signature: Hex;
  // Just the signed inputs needed to recompute the digest and the window. Never trust a detached
  // claim that a signature over an arbitrary digest names this member or grants this scope.
  salt: string;
  caveats: { enforcer: Address; terms: Hex }[];
}
// An owner can retain the digest of the two governor-held proofs, never the member's
// private grant to the governor. The governor must be reachable to use this reference.
type RecordedWitness = Observation & { kind: 'record'; issuer: NetworkSite['governor']; signature?: never };
export type MembershipWitness = GrantWitness | RecordedWitness;

const account = (a: unknown): a is Address =>
  typeof a === 'string' && /^0x[0-9a-f]{40}$/i.test(a) && !/^0x0{39}[01]$/i.test(a);
const bytes = (v: unknown, max: number): v is Hex =>
  typeof v === 'string' && v.length <= 2 + 2 * max && /^0x(?:[a-f0-9]{2})+$/i.test(v);
const validEstate = (env: NetworkMembershipEnv) => networkSite(env) !== null && account(env.DELEGATION_MANAGER) &&
  account(env.TIMESTAMP_ENFORCER) && account(env.VALUE_ENFORCER);

// Recognize the precise organization and workspace access grants issued by Home's membership
// ceremonies. A person's own grant to the org, an arbitrary document share or a payment cannot qualify.
function memberShape(env: NetworkMembershipEnv, terms: Hex, acceptance: boolean) {
  const { governor } = networkSite(env)!;
  const groups = decodeVaultRecordScopeTerms(terms);
  if (groups.length !== 1) return false;
  const { server, resources, ops } = groups[0]!;
  if (server !== vaultServerId(env) || ops.length !== 1 || ops[0] !== 'read') return false;
  const permits = (resource: string) => vaultRecordScopeAllows(groups, { server, resource, op: 'read' });
  if (acceptance) {
    const card = 'vault:member.profile:' + governor;
    return resources.length === 1 && resources[0] === card && permits(card);
  }
  const workspaceScopes = ['vault:directory.data','vault:conversation.index','vault:content.catalog','vault:content.artifact.*'];
  return (resources.length === 1 && resources[0] === 'vault:org.profile' && permits('vault:org.profile')) ||
    (resources.length === workspaceScopes.length && workspaceScopes.every(s => resources.includes(s)) && permits('vault:directory.data'));
}

async function verifiedWire(env: NetworkMembershipEnv, owner: Address, issuer: Address, kind: Kind | 'acceptance',
  grant: DelegationWireLike, checkedAt: number) {
  const site = networkSite(env);
  if (!site) return null;
  const { workspace, governor, chainId } = site;
  const accepting = kind === 'acceptance';
  const delegator = accepting ? owner : issuer;
  const delegate = accepting ? issuer : owner;
  if (!validEstate(env) || !account(owner) || (issuer !== workspace && issuer !== governor) ||
    !Number.isSafeInteger(checkedAt) || checkedAt > Date.now() || checkedAt + mandateLifetime <= Date.now() ||
    grant?.delegator?.toLowerCase() !== delegator || grant.delegate?.toLowerCase() !== delegate ||
    grant.authority !== ROOT_AUTHORITY || !bytes(grant.signature, 4096) ||
    typeof grant.salt !== 'string' || !/^\d{1,78}$/.test(grant.salt) || BigInt(grant.salt) >= 2n ** 256n ||
    !Array.isArray(grant.caveats) || grant.caveats.length !== 3) return null;
  const caveats: GrantWitness['caveats'] = [];
  for (const c of grant.caveats) {
    if (!account(c.enforcer) || !bytes(c.terms, 4096) || (c.args !== undefined && c.args !== '0x')) return null;
    caveats.push({ enforcer:c.enforcer.toLowerCase() as Address, terms:c.terms });
  }
  const wire = { delegator, delegate, authority:ROOT_AUTHORITY, salt:grant.salt, signature:grant.signature, caveats };
  const byKind = new Map(caveats.map(c => [c.enforcer as string, c.terms]));
  const clock = byKind.get(env.TIMESTAMP_ENFORCER!.toLowerCase());
  const value = byKind.get(env.VALUE_ENFORCER!.toLowerCase());
  if (byKind.size !== 3 || clock?.length !== 130 || !value || !/^0x0{64}$/.test(value)) return null;
  const {validAfter, validUntil} = decodeTimestampTerms(clock);
  const expiresAt = Math.min(checkedAt + mandateLifetime, Number(validUntil) * 1000);
  if (BigInt(checkedAt) < validAfter * 1000n || Date.now() >= expiresAt) return null;
  const delegationManager = env.DELEGATION_MANAGER as Address;
  if (kind === 'member' || accepting) {
    const scope = byKind.get(VAULT_RECORD_SCOPE_ENFORCER.toLowerCase());
    if (!scope || !memberShape(env,scope,accepting)) return null;
  } else if (kind !== 'steward' || !await oversightShapeCheck(oversightContractsFromEnv(env), {chainId,delegationManager})({
    org:issuer, person:owner, wire,
  })) return null;
  const digest = hashDelegation(delegationOfWire(wire),chainId,delegationManager);
  let unavailable = false;
  const ok = await verifyDelegationWire({
    wire, expectedDelegator:delegator, expectedDelegate:delegate,
    enforcers:enforcersFromEnv(env as Record<string,string | undefined>),
    checks:{digest: d => hashDelegation(d, chainId, delegationManager), ...observedWireChecks(actReadsOf(env), observation => {
      if (!isConfirmedEvidence(observation)) unavailable = true;
    })},
  });
  if (unavailable) throw new AuthorityUnavailable();
  if (!ok || Date.now() >= expiresAt) return null;
  return {expiresAt,digest,signature:wire.signature,salt:wire.salt,caveats};
}


// Only these category names cross the governor boundary. Never expose an underlying
// RPC/vault failure, principal, invitation, grant or record body to a relying app.
export class GovernorWitnessUnavailable extends Error {
  constructor(readonly reason: 'grantRequired' | 'governorReadUnavailable' | 'authorityUnavailable') {
    super('The Salt Exchange membership check is unavailable.');
    this.name = 'GovernorWitnessUnavailable';
  }
}

// Called exclusively inside the Salt governor object, with both reads served by its
// own grants. The membership supplies the member's acceptance and the invitation
// supplies the organization's admission. A pending invitation by itself is inert.
// Home records a join on the membership, leaving the invitation labeled "pending".
export async function recordedNetworkWitness(
  env: NetworkMembershipEnv, principal: string, member: unknown,
  readMembership: (resource: string) => Promise<unknown>,
  readInvitation: (resource: string) => Promise<unknown>,
): Promise<RecordedWitness | null> {
  const site = networkSite(env);
  if (!site) return null;
  const { workspace, governor } = site;
  if (!validEstate(env) || principal !== governor || !account(member) || member !== member.toLowerCase() ||
      member === governor || member === workspace) return null;
  const rec = await readMembership('org.membership:member:' + member) as {
    type?: string; memberAgent?: string; organizationAgent?: string; endedAt?: unknown;
    roleAssignment?: { materializedByDelegation?: DelegationWireLike };
  } | null;
  const consent = rec?.roleAssignment?.materializedByDelegation;
  if (rec?.type !== 'ap.org.membership.v1' || rec.endedAt != null || rec.memberAgent?.toLowerCase() !== member ||
      rec.organizationAgent?.toLowerCase() !== governor || !consent) return null;
  const invite = await readInvitation('org.invite:agent:' + member) as {
    status?: string; delegation?: DelegationWireLike;
  } | null;
  if (!invite?.delegation || (invite.status !== 'pending' && invite.status !== 'accepted')) return null;
  const checkedAt = Date.now();
  const [admission,acceptance] = await Promise.all([
    verifiedWire(env,member,governor,'member',invite.delegation,checkedAt),
    verifiedWire(env,member,governor,'acceptance',consent,checkedAt),
  ]).catch((error: unknown) => {
    if (error instanceof AuthorityUnavailable) throw new GovernorWitnessUnavailable('authorityUnavailable');
    throw new GovernorWitnessUnavailable('governorReadUnavailable');
  });
  if (!admission || !acceptance) return null;
  const expiresAt = Math.min(admission.expiresAt,acceptance.expiresAt);
  if (Date.now() >= expiresAt) return null;
  return { app:context, kind:'record', owner:member, issuer:governor, checkedAt, expiresAt,
    digest:keccak256(concatHex([admission.digest,acceptance.digest])) };
}

async function governorWitness(env: NetworkMembershipEnv, member: Address): Promise<RecordedWitness | null> {
  const site = networkSite(env);
  if (!site) return null;
  const { governor } = site;
  if (!env.INTERACTIONS) return null;
  let w: RecordedWitness;
  try {
    const stub = env.INTERACTIONS.get(env.INTERACTIONS.idFromName(governor));
    const response = await stub.fetch(new Request('https://do/interactions/' + governor + '/' + NETWORK_MEMBER_OP,{
      method:'POST', headers:internalHeaders(env), body:JSON.stringify({member}),
    }));
    // InteractionsDO also returns 409 before dispatch for an absent or stale storage grant.
    if (response.status === 409) throw new GovernorWitnessUnavailable('grantRequired');
    const reply = await response.json() as {ok?:boolean; reason?: unknown; witness?: RecordedWitness|null};
    if (!response.ok || reply?.ok !== true || reply.witness === undefined) {
      throw new GovernorWitnessUnavailable(reply?.reason === 'authorityUnavailable' ? 'authorityUnavailable' : 'governorReadUnavailable');
    }
    if (reply.witness === null) return null;
    w = reply.witness;
  } catch (error) {
    if (error instanceof GovernorWitnessUnavailable) throw error;
    throw new GovernorWitnessUnavailable('governorReadUnavailable');
  }
  const now = Date.now();
  if (w.app !== context || w.issuer !== governor || w.owner !== member || w.kind !== 'record' ||
      !Number.isSafeInteger(w.checkedAt) || w.checkedAt > now || !Number.isSafeInteger(w.expiresAt) ||
      w.expiresAt > w.checkedAt + mandateLifetime || w.expiresAt <= now || !/^0x[0-9a-f]{64}$/.test(w.digest)) throw new GovernorWitnessUnavailable('governorReadUnavailable');
  return w;
}

/** Take a fresh reading using the verified Salt app bearer. The token exists only for this request. */
export async function networkMembership(env: NetworkMembershipEnv, owner: string, token: string): Promise<MembershipWitness|null> {
  const site = networkSite(env);
  if (!site) return null;
  const { workspace, governor, chainId, home } = site;
  if (!validEstate(env) || !account(owner) || env.BROKER_ISS?.replace(/\/$/,'') !== home || !token) return null;
  const who = await verifyRelyingIdToken(token,env);
  if (!who.ok && who.status >= 500) throw new AuthorityUnavailable('session');
  const member = owner.toLowerCase() as Address;
  // Match Salt's own account gate. The generic verifier accepts other chains for other apps.
  if (!who.ok || who.clientId !== context || who.sa.toLowerCase() !== member ||
      ![member, 'eip155:' + chainId + ':' + member].includes(who.caip.toLowerCase())) return null;
  const response = await fetch(home + '/connect/related-orgs', {
    headers:{ authorization:'Bearer ' + token }, redirect:'manual', cache:'no-store', signal:AbortSignal.timeout(15000),
  }).catch(() => { throw new AuthorityUnavailable('links'); });
  if (response.status === 429 || response.status >= 500) throw new AuthorityUnavailable('links');
  if (!response.ok || response.redirected) return null;
  const {orgs} = (await response.json().catch(() => null) ?? {}) as { orgs?: {
    orgAgent?: string; status?: string; relationship?: string; membershipDelegation?: DelegationWireLike;
    memberAccessDelegation?: DelegationWireLike; stewardshipDelegation?: DelegationWireLike;
  }[] };
  if (!Array.isArray(orgs) || orgs.some(row => !row || typeof row !== 'object')) throw new AuthorityUnavailable('links');
  const checkedAt = Date.now();
  let unavailable = false;
  const rows = orgs.filter(r => typeof r?.orgAgent === 'string' && (workspace === r.orgAgent.toLowerCase() || governor === r.orgAgent.toLowerCase()));
  if (rows.some(r => r.status !== undefined && r.status !== 'active') ||
      new Set(rows.map(r => r.orgAgent!.toLowerCase())).size !== rows.length) return null;
  for (const r of rows) {
    const issuer = r.orgAgent!.toLowerCase() as Address;
    const steward = r.relationship === 'steward' ? r.stewardshipDelegation : undefined;
    for (const [kind,grant] of [['member',r.memberAccessDelegation],['member',r.membershipDelegation],['steward',steward]] as const) {
      if (!grant) continue;
      try {
        const proof = await verifiedWire(env,member,issuer,kind,grant,checkedAt);
        if (proof) return {app:context,owner:member,issuer,kind,checkedAt,...proof};
      } catch (error) {
        if (error instanceof AuthorityUnavailable) unavailable = true;
        // A malformed link cannot authorize or obstruct another independently verified grant.
      }
    }
  }
  if (unavailable) throw new AuthorityUnavailable();
  // A legacy link or a projection rebuilt from relationships.data may contain only
  // the person's own acceptance. Only the governor can supply the other half.
  return governorWitness(env,member);
}

/** Use the owner's local witness only. Peer messages cannot supply or replace membership. */
export async function verifyNetworkMembership(env: NetworkMembershipEnv, owner: string, witness: MembershipWitness): Promise<boolean> {
  try {
    if (!validEstate(env) || !account(owner) || witness?.app !== context || witness.owner !== owner.toLowerCase() ||
        !Number.isSafeInteger(witness.checkedAt) || witness.checkedAt > Date.now() ||
        !Number.isSafeInteger(witness.expiresAt) || Date.now() >= witness.expiresAt ||
        witness.expiresAt > witness.checkedAt + mandateLifetime) return false;
    if (witness.kind === 'record') {
      if (witness.issuer !== networkSite(env)?.governor) return false;
      const current = await governorWitness(env,witness.owner);
      return !!current && current.digest === witness.digest && current.expiresAt >= witness.expiresAt;
    }
    if (witness.kind !== 'member' && witness.kind !== 'steward') return false;
    const checked = await verifiedWire(env,witness.owner,witness.issuer,witness.kind,{
      delegator:witness.issuer, delegate:witness.owner, authority:ROOT_AUTHORITY, signature:witness.signature,
      salt:witness.salt, caveats:witness.caveats,
    },witness.checkedAt);
    return !!checked && checked.digest === witness.digest && checked.expiresAt === witness.expiresAt;
  } catch { return false; }
}
