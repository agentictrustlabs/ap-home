// Spec 455. The private Home session stays at Home. A restricted session refers to exactly
// one approved client and a short-lived invocation key. It is never a site-login delegation.
import { z } from 'zod';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import type { Hex } from 'viem';
import { addr, descriptor } from './private-agent.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const time = z.int().positive();
const hash = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform(v => v as Hex);
const origin = z.url({ protocol: /^https$/ }).refine(v => new URL(v).origin === v);
const redirect = z.url({ protocol: /^https$/ }).max(512).refine(v => {
  const u = new URL(v);
  return v === u.origin + u.pathname && !u.username && !u.password;
});
const operations = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./:_-]{0,159}$/)).min(1).max(32)
  .refine(a => a.length === new Set(a).size);
const challenge = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const membershipAction = z.enum(['join', 'renew']);
const deployment = { issuer: origin, town: id, chainId: time, epoch: z.string().regex(/^ep_[0-9a-f]{16}$/), factory: addr };
export const workspaceClient = z.strictObject({
  ...deployment, client_id: id, clientName: z.string().trim().min(1).max(100), redirect_uri: redirect,
  governor: addr, workspace: addr, operations, membership: z.literal('profile-pair-v1').optional(),
}).refine(c => c.governor !== c.workspace && new URL(c.redirect_uri).origin !== c.issuer);
export const workspaceClients = z.array(workspaceClient).min(1).max(32)
  .refine(rows => new Set(rows.map(row => row.client_id)).size === rows.length);
export type WorkspaceClient = z.infer<typeof workspaceClient>;
export const workspaceRequest = z.strictObject({
  client_id: id, redirect_uri: redirect, state: z.string().regex(/^[a-zA-Z0-9_-]{22,128}$/),
  code_challenge_method: z.literal('S256'), code_challenge: challenge, session_key: addr,
});
export type WorkspaceRequest = z.infer<typeof workspaceRequest>;
const browser = { agent: addr, session: hash };
const token = { sessionToken: hash };
export const workspaceCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), ...browser }),
  z.strictObject({ op: z.literal('review'), ...browser, request: workspaceRequest }),
  z.strictObject({ op: z.literal('approve'), ...browser, request: workspaceRequest, review: hash,
    membership: membershipAction.optional() }),
  z.strictObject({ op: z.literal('withdraw'), ...browser, client_id: id }),
  z.strictObject({ op: z.literal('token'), client_id: id, redirect_uri: redirect, code: hash,
    code_verifier: z.string().regex(/^[a-zA-Z0-9._~-]{43,128}$/) }),
  z.strictObject({ op: z.literal('status'), ...token }),
  z.strictObject({ op: z.literal('related-orgs'), ...token }),
]);
export const workspaceQuery = z.strictObject({ iss: origin, chainId: time, command: workspaceCommand });
export type WorkspaceQuery = z.infer<typeof workspaceQuery>;
export const workspaceReview = z.strictObject({
  clientName: z.string(), workspace: addr, governor: addr, origin, owner: addr, actions: operations, expires: time, review: hash,
  membership: membershipAction.optional(),
});
export type WorkspaceReview = z.infer<typeof workspaceReview>;
const claims = { ...deployment, workspace: addr, origin, owner: addr, enrollment: hash, session: hash,
  sessionKey: addr, operations, audience: id, issuedAt: time, expiresAt: time, configuration: hash };
export const workspaceStatus = z.strictObject({ ...claims, active: z.literal(true), block: time, checkedAt: time });
export const workspaceToken = workspaceStatus.extend(token);
export type WorkspaceStatus = z.infer<typeof workspaceStatus>;
// Only approval metadata leaves the vault. This list is never admission evidence.
export const workspaceApprovals = z.strictObject({
  owner: addr, grants: z.array(z.strictObject({
    client_id: id, expires: time,
    details: z.strictObject({ clientName: z.string(), origin, workspace: addr, actions: operations,
      governor: addr.optional(), membership: membershipAction.optional() }).nullable(),
  })).max(32),
});
export type WorkspaceApprovals = z.infer<typeof workspaceApprovals>;
export const workspaceProof = z.strictObject({
  profile: z.literal('ap-home-workspace-consent-v1'), client: workspaceClient, owner: addr, enrollment: hash,
  homeSession: hash, session: hash, sessionKey: addr, method: z.enum(['email', 'google']), initializationDigest: hash,
  membership: z.strictObject({ invitation: hash, action: membershipAction, expires: time, salt: hash }).optional(),
  chainId: time, requestDigest: hash, codeChallenge: challenge, created: time, expires: time,
}).refine(g => !!g.membership === !!g.client.membership &&
  (!g.membership || g.membership.expires === g.expires) &&
  g.chainId === g.client.chainId && g.expires > g.created && g.expires <= g.created + 900 &&
  new Set([g.owner, g.sessionKey, g.client.governor, g.client.workspace, g.client.factory]).size === 5);
export type WorkspaceProof = z.infer<typeof workspaceProof>;
export const workspaceDigest = (proof: WorkspaceProof) => accountDigest(workspaceProof.parse(proof));
const signature = z.string().max(16386).regex(/^0x(?:[0-9a-f]{2})+$/).transform(v => v as Hex);
export const workspaceAuthorization = z.strictObject({
  proof: workspaceProof, plan: descriptor,
  wrapper: signature, memberSignature: signature.optional(),
}).refine(({ proof: g, plan, memberSignature }) => !!g.membership === !!memberSignature &&
  g.owner === plan.address && g.chainId === plan.chainId &&
  g.client.factory === plan.factory && g.initializationDigest === plan.initializationDigest);

export type WorkspaceAuthorization = z.infer<typeof workspaceAuthorization>;

// Only the registered governor's reciprocal profile grants may leave Home.
// Other relationship metadata, stewardship, and operational wires stay private.
const bytes = z.string().max(32770).regex(/^0x(?:[0-9a-f]{2})+$/i);
const wireAddress = z.string().toLowerCase().pipe(addr);
const grant = z.object({
  delegator: wireAddress, delegate: wireAddress, authority: z.string().regex(/^0x[0-9a-f]{64}$/i),
  signature: bytes, salt: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
  caveats: z.array(z.object({ enforcer: wireAddress, terms: bytes, args: z.literal('0x').optional() })).length(3),
});
export const workspaceMember = z.object({
  orgAgent: wireAddress, relationship: z.literal('member'), status: z.literal('active').optional(),
  memberAccessDelegation: grant, membershipDelegation: grant,
});
export const workspaceReply = z.union([workspaceApprovals, workspaceReview, workspaceStatus, workspaceToken,
  z.strictObject({ redirect: z.url({ protocol: /^https$/ }) }),
  z.strictObject({ withdrawn: z.literal(true) }),
  z.strictObject({ governor: addr, owner: addr, session: hash, member: workspaceMember.optional() }),
]);
export type WorkspaceReply = z.infer<typeof workspaceReply>;
