// An approved governor answers for exactly one addressed invitation. It never
// accepts caller-selected records or an organization wire supplied by the app.
import { z } from 'zod';
import { isErc6492Signature, type Hex } from 'viem';
import { addr } from '@ap-home/shared/private-agent';
import { workspaceAuthorization, workspaceDigest, workspaceMember } from '@ap-home/shared/workspace-session';
import { buildVaultRecordScopeCaveat, decodeTimestampTerms, encodeValueTerms, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { relationshipCredentialDigest, termsDigestOf } from '@agenticprimitives/agent-relationships';
import { delegationOfWire } from '@agenticprimitives/a2a';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { membershipConsent, workspacePermissions } from './workspace-registration.js';
import readers from './workspace-playbook-readers.json';
import { membershipDigest, membershipWire } from './workspace-consent.js';
import { membershipRecord, membershipRecordKey, type OrganizationMembershipRecordV1 } from './org-membership-record.js';
import { PLAIN_MEMBER } from './org-role.js';
import { vaultServerId } from './vault-server-id.js';
import { privateSettings } from './private-agent-ap1.js';
import { pinnedEpoch } from './private-agent-reader.js';
import type { IncomingDelegation } from './index.js';
import type { PrivateAgentReader } from './private-agent-gate.js';

const hash = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform(v => v as Hex);
const wire = workspaceMember.shape.memberAccessDelegation;
export const workspaceInvitationQuery = z.strictObject({
  owner: addr, governor: addr, workspace: addr, client_id: z.string().min(1),
});
export const workspaceInvitation = z.strictObject({
  memberAccessDelegation: wire, digest: hash, active: z.boolean(), expiresAt: z.int().positive(),
});
export const workspaceAcceptance = workspaceInvitationQuery.extend({
  digest: hash, authorization: workspaceAuthorization, membershipDelegation: workspaceMember.shape.membershipDelegation,
});
export type WorkspaceInvitationQuery = z.infer<typeof workspaceInvitationQuery>;
export type WorkspaceInvitation = z.infer<typeof workspaceInvitation>;
export type WorkspaceAcceptance = z.infer<typeof workspaceAcceptance>;
export interface WorkspaceInvitationPort {
  workspaceInvitation?(query: WorkspaceInvitationQuery): Promise<WorkspaceInvitation | null>;
  workspaceAccept?(query: WorkspaceAcceptance): Promise<boolean>;
}

const permits = workspacePermissions(readers);
type Estate = { BROKER_ISS?: string; CHAIN_ID: string; VAULT_SERVER_ID?: string };
export function registeredWorkspaceMembership(env: Estate, q: WorkspaceInvitationQuery) {
  return q.owner !== q.governor && q.owner !== q.workspace && vaultServerId(env) === 'demo-mcp' &&
    permits(env, q.client_id, q.governor, membershipConsent, q.workspace);
}

type Wire = IncomingDelegation;
type Governor = {
  env: Estate & { ESTATE_ID?: string; DELEGATION_MANAGER?: string; VALUE_ENFORCER?: string; TIMESTAMP_ENFORCER?: string };
  principal: string;
  invitation(key: string): Promise<unknown>;
  membership(key: string): Promise<unknown>;
  verify(w: Wire, owner: Hex): Promise<boolean>;
  verifyOffer(digest: Hex, signature: Hex): Promise<boolean>;
};
const seconds = () => Math.floor(Date.now() / 1000);
// The invitation harness can attach the governor's half of a separate
// has-member credential. Never countersign it or infer authority from it.
// Reject any extra terms, roles, household facets or a pre-signed subject.
const relationshipOffer = z.strictObject({
  type: z.literal('ap.relationship-credential.v1'), kind: z.literal('has-member'),
  subject: addr, object: addr, chainId: z.int().positive(), issuedAt: z.iso.datetime(),
  termsDigest: z.literal(termsDigestOf(undefined)), digest: hash,
  signatures: z.strictObject({ object: z.literal('0x03') }),
});
const offer = z.strictObject({
  organizationKind: z.literal('org'), status: z.enum(['pending', 'accepted']), delegation: wire,
  createdAt: z.int().positive(), invitedBy: addr, expiresAt: z.int().positive().optional(),
  relationshipOffer: relationshipOffer.optional(),
});
const record = z.object({
  type: z.literal('ap.org.membership.v1'), memberAgent: addr, organizationAgent: addr,
  workspaceConsentDigest: hash, admittedVia: z.literal('invitation'), admittedAt: z.iso.datetime(), endedAt: z.never().optional(),
  roleAssignment: z.object({ assignedRole: z.literal(PLAIN_MEMBER), materializedByDelegation: wire,
    householdRole: z.never().optional(), kinRelation: z.never().optional(), roleDefinitionId: z.never().optional() }),
});

// Read both organization records under its own distinct grants. A tombstone
// remains decisive even while the old grant is still live on the chain.
async function current(g: Governor, q: WorkspaceInvitationQuery) {
  const { env, principal } = g;
  const settings = privateSettings(env.ESTATE_ID);
  if (q.governor !== principal || !registeredWorkspaceMembership(env, q) || settings.issuer !== env.BROKER_ISS ||
      settings.chainId !== Number(env.CHAIN_ID) || settings.manager !== env.DELEGATION_MANAGER?.toLowerCase() ||
      settings.enforcers.timestamp !== env.TIMESTAMP_ENFORCER?.toLowerCase()) return null;
  const [addressed, raw] = await Promise.all([
    g.invitation('org.invite:agent:' + q.owner), g.membership(membershipRecordKey(q.owner)),
  ]);
  const invite = offer.parse(addressed);
  const existing = raw === null ? null : record.parse(raw);
  if (existing ? existing.memberAgent !== q.owner || existing.organizationAgent !== principal ||
      existing.roleAssignment.materializedByDelegation.delegator !== q.owner ||
      existing.roleAssignment.materializedByDelegation.delegate !== principal : invite.status !== 'pending') return null;
  // The shared wire parser already bounds each byte string and checks hex.
  const w = invite.delegation as IncomingDelegation;
  const scope = buildVaultRecordScopeCaveat([{ server: vaultServerId(env), resources: ['vault:org.profile'], ops: ['read'] }]);
  const terms = (address?: string) => w.caveats.find(c => c.enforcer === address?.toLowerCase())?.terms.toLowerCase();
  const time = terms(env.TIMESTAMP_ENFORCER);
  if (invite.createdAt > Date.now() || w.delegator !== principal || w.delegate !== q.owner ||
      w.authority.toLowerCase() !== ROOT_AUTHORITY || isErc6492Signature(w.signature as Hex) ||
      BigInt(w.salt) >= 2n ** 256n || !time || time.length !== 130 ||
      terms(scope.enforcer) !== scope.terms.toLowerCase() || terms(env.VALUE_ENFORCER) !== encodeValueTerms(0n)) return null;
  const { validAfter, validUntil } = decodeTimestampTerms(time as Hex);
  const expiresAt = Math.min(Number(validUntil), invite.expiresAt ? Math.floor(invite.expiresAt / 1000) : Infinity);
  if (validAfter > BigInt(seconds()) || !Number.isSafeInteger(expiresAt) || expiresAt <= seconds()) return null;
  const extra = invite.relationshipOffer;
  if (extra && (extra.subject !== q.owner || extra.object !== principal || extra.chainId !== settings.chainId ||
      Date.parse(extra.issuedAt) > invite.createdAt || relationshipCredentialDigest(extra) !== extra.digest)) return null;
  const [access, approved] = await Promise.all([
    g.verify(w, q.owner), extra ? g.verifyOffer(extra.digest, extra.signatures.object) : true,
  ]);
  if (!access || !approved || expiresAt <= seconds()) return null;
  // Commit to the specific invitation and its issuance, independent of the
  // membership's pending → active transition. Replacing either record denies
  // renewal until the governor has resolved the conflicting evidence.
  const digest = accountDigest({ client: q.client_id, workspace: q.workspace, createdAt: invite.createdAt,
    ...(extra && { relationshipOffer: extra.digest }),
    admission: hashDelegation(delegationOfWire(w), settings.chainId, settings.manager) });
  if (existing && existing.workspaceConsentDigest !== receipt(digest, existing.admittedAt,
    existing.roleAssignment.materializedByDelegation)) return null;
  return { projection: { memberAccessDelegation: invite.delegation, digest, active: !!existing, expiresAt }, existing };
}

export async function reviewInvitation(g: Governor, input: unknown): Promise<WorkspaceInvitation | null> {
  try { return (await current(g, workspaceInvitationQuery.parse(input)))?.projection ?? null; }
  catch { return null; }
}

function receipt(invitation: Hex, admittedAt: string, consent: WorkspaceAcceptance['membershipDelegation']) {
  return accountDigest({ invitation, admittedAt, consent });
}

type Acceptance = Governor & {
  reader: PrivateAgentReader;
  write(key: string, value: OrganizationMembershipRecordV1 & {workspaceConsentDigest: Hex}): Promise<void>;
};
// The caller serializes this operation with membership changes and removals.
// Neither a review nor a renewal writes or reopens an organization record.
export async function acceptInvitation(g: Acceptance, input: unknown): Promise<boolean> {
  try {
    const q = workspaceAcceptance.parse(input);
    const { proof, plan, wrapper, memberSignature } = q.authorization;
    const { client, membership } = proof, settings = privateSettings(g.env.ESTATE_ID);
    const timely = () => proof.created <= seconds() && seconds() - proof.created < 60 && proof.expires > seconds();
    if (q.governor !== g.principal || !registeredWorkspaceMembership(g.env, q) ||
        !timely() || !membership || !memberSignature || membership.invitation !== q.digest ||
        proof.owner !== q.owner || client.client_id !== q.client_id || client.workspace !== q.workspace ||
        client.governor !== q.governor || client.issuer !== settings.issuer || client.town !== settings.town ||
        client.chainId !== settings.chainId || client.factory !== settings.factory || client.epoch !== pinnedEpoch(settings.chainId) ||
        accountDigest(q.membershipDelegation) !== accountDigest(membershipWire(proof, memberSignature))) return false;
    // Independently verify both the reviewed action and the exact member profile
    // grant against the pinned factory and verified undeployed account.
    const consent = { purpose: 'delegation-grant' as const, plan, digest: workspaceDigest(proof), wrapper };
    const grant = { ...consent, digest: membershipDigest(proof), wrapper: memberSignature };
    // An adapter that implements joint verification must answer for both or
    // refuse. Never retry a rejected pair with individual observations.
    const observations = g.reader.verifyPairAt
      ? [await g.reader.verifyPairAt(consent, grant)]
      : await Promise.all([g.reader.verifyAt?.(consent), g.reader.verifyAt?.(grant)]);
    for (const evidence of observations) {
      if (!evidence || evidence.epoch !== client.epoch || evidence.block !== observations[0]?.block ||
          !Number.isSafeInteger(evidence.block) || evidence.block < 1 ||
          !Number.isSafeInteger(evidence.checkedAt) || evidence.checkedAt < proof.created ||
          evidence.checkedAt > seconds() || !timely()) return false;
    }
    const checked = await current(g, q);
    if (!checked || checked.projection.digest !== q.digest || checked.projection.expiresAt < proof.expires || !timely()) return false;
    if (membership.action === 'renew') return !!checked.existing;
    if (checked.existing)
      return accountDigest(checked.existing.roleAssignment.materializedByDelegation) === accountDigest(q.membershipDelegation);
    const joined = membershipRecord({ member: q.owner, org: q.governor, assignedRole: PLAIN_MEMBER,
      admittedVia: 'invitation', delegation: q.membershipDelegation });
    await g.write(membershipRecordKey(q.owner), { ...joined,
      workspaceConsentDigest: receipt(q.digest, joined.admittedAt, q.membershipDelegation) });
    return true;
  } catch { return false; }
}
