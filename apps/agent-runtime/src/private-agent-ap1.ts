// AP1, AP3 and Faithnet are development estates. Both ends of the private account binding
// compile the same scope. No request can supply a chain, manager or domain.
import { membershipDigest } from './workspace-consent.js';
import { workspaceDigest, workspaceProof } from '@ap-home/shared/workspace-session';
import { z } from 'zod';
import { CONTRACTS } from '@ap-home/deployments/fr-town-2';
import { CONTRACTS as HN } from '@ap-home/deployments/hn-town';
import { CONTRACTS as FAITHCHAIN } from '@ap-home/deployments/faithchain-5';
import { reservedRequest, reservedRequestDigest, personProfileDigest, personProfileGrant } from '@ap-home/shared/person-access';
import { appAccessDigest, appAccessGrant } from '@ap-home/shared/app-access';
import { addr, privateDisplayName } from '@ap-home/shared/private-agent';
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { buildMethodAuthorityCaveats, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import type { Hex } from 'viem';
import { principal, custodyDigest } from './private-agent-principal.js';
import type { PrivateAgentPorts, PrivateAgentReader } from './private-agent-gate.js';

const lower = (address: string) => addr.parse(address.toLowerCase());
function estateSettings(estate: 'ap1-estate' | 'ap3-estate' | 'faithnet', town: string, issuer: string, contracts: typeof CONTRACTS | typeof HN | typeof FAITHCHAIN) {
  const audience = 'demo-sso', chainId = contracts.chainId;
  return Object.freeze({
    issuer, audience, chainId, town,
    factory: lower(contracts.agentAccountFactory), manager: lower(contracts.delegationManager),
    agreementDigest: digest({ profile: 'ap-private-agent-v2', estate, town, chainId, audience, usage: 'private-sign-in-and-single-display-name' }),
    enforcers: Object.freeze({ timestamp: lower(contracts.timestampEnforcer),
      allowedTargets: lower(contracts.allowedTargetsEnforcer), allowedMethods: lower(contracts.allowedMethodsEnforcer) }),
  });
}
export const settings = estateSettings('ap1-estate', 'fr-town-2', 'https://ap1.agenticprimitives.net', CONTRACTS);
export const ap3Settings = estateSettings('ap3-estate', 'hn-town', 'https://ap3.agenticprimitives.net', HN);
export const faithnetSettings = estateSettings('faithnet', 'faithchain', 'https://www.faithnet.me', FAITHCHAIN);
export function privateSettings(id: string | undefined) {
  if (id === 'ap1-estate') return settings;
  if (id === 'ap3-estate') return ap3Settings;
  if (id === 'faithnet') return faithnetSettings;
  throw Error('private_account_scope');
}
export { principal };
const hash = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform(x => x as Hex);
const action = { agent: addr, delegate: addr, salt: hash, created: z.int().positive(), expires: z.int().positive() };
export const purpose = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('email'), agent: addr, nonce: hash, start: z.int().positive() }),
  z.strictObject({ kind: z.literal('google'), agent: addr, nonce: hash, start: z.int().positive() }),
  z.strictObject({ kind: z.literal('grant'), ...action }),
  z.strictObject({ kind: z.literal('member'), agent: addr, proof: reservedRequest }),
  z.strictObject({ kind: z.literal('workspace-member'), agent: addr, proof: workspaceProof }),
  z.strictObject({ kind: z.literal('workspace'), agent: addr, proof: workspaceProof }),
  z.strictObject({ kind: z.literal('profile'), agent: addr, grant: personProfileGrant }),
  z.strictObject({ kind: z.literal('app'), agent: addr, grant: appAccessGrant }),
  z.strictObject({ kind: z.literal('field'), ...action, displayName: privateDisplayName }),
]);
export type PrivatePurpose = z.infer<typeof purpose>;
type Subject = Parameters<PrivateAgentPorts['custodian']>[0];
export interface AccountService extends PrivateAgentReader {
  initialSigner(subject: Subject): Promise<Hex>;
  approve(subject: Subject, intent: PrivatePurpose): Promise<Hex>;
}
export function messageFor(raw: Subject, intent: PrivatePurpose, now: number, scopeSettings = settings) {
  const identity = principal.parse(raw);
  const methodName = 'iss' in identity ? 'google' : 'email';
  const q = purpose.parse(intent);
  const { issuer: iss, audience: aud, chainId, enforcers, agreementDigest, manager } = scopeSettings;
  const scope = { iss, aud, chainId };
  if (q.kind === 'workspace' || q.kind === 'workspace-member') {
    const g = q.proof;
    if (g.owner !== q.agent || g.chainId !== chainId || g.method !== methodName || g.client.issuer !== iss ||
        g.client.factory !== scopeSettings.factory || g.client.town !== scopeSettings.town ||
        g.created > now || g.created <= now - 60 || g.expires <= now) throw Error('workspace_signing_scope');
    return q.kind === 'workspace-member' ? membershipDigest(g) : workspaceDigest(g);
  }
  if (q.kind === 'member') {
    const {proof} = q;
    if (proof.owner !== q.agent || proof.iss !== iss || proof.chainId !== chainId || proof.method !== methodName ||
        proof.created > now || proof.created <= now - 60 || proof.expires <= now) throw Error('reserved_signing_scope');
    return reservedRequestDigest(proof);
  }
  if (q.kind === 'profile') {
    const g = q.grant;
    if (g.owner !== q.agent || g.iss !== iss || g.chainId !== chainId || g.method !== methodName ||
        g.created > now || g.created <= now - 60 || g.expires <= now) throw Error('private_profile_scope');
    return personProfileDigest(g);
  }
  if (q.kind === 'app') {
    const g = q.grant;
    if (g.owner !== q.agent || g.iss !== iss || g.chainId !== chainId || g.method !== methodName ||
        g.created > now || g.created <= now - 120 || g.expires <= now) throw Error('reserved_app_scope');
    return appAccessDigest(g);
  }
  const at = 'start' in q ? q.start : q.created;
  if (at > now + 5 || at <= now - 60) throw Error('private_expired');
  if (q.kind === 'email' || q.kind === 'google') {
    if (q.kind !== methodName) throw Error('private_sign_in_scope');
    const subject = custodyDigest(scope, identity);
    const profile = q.kind === 'email' ? 'ap-home-email-sign-in-v1' : 'ap-home-google-sign-in-v1';
    return digest({ ...scope, profile, agent: q.agent,
      agreementDigest, nonce: q.nonce, start: q.start, subject });
  }
  if (methodName !== 'email' || q.delegate === q.agent || q.expires !== q.created + 900) throw Error('private_grant_scope');
  const method = 'agent.profile.displayName.read';
  const grant = hashDelegation({ delegator: q.agent, delegate: q.delegate, authority: ROOT_AUTHORITY,
    salt: BigInt(q.salt), signature: '0x', caveats: buildMethodAuthorityCaveats({ target: q.agent, method, enforcers,
      window: { validAfter: q.created, validUntil: q.expires - 1 } }) }, chainId, manager);
  if (q.kind === 'grant') return grant;
  return digest({ profile: 'ap-private-profile-field-v2', ...scope, agreementDigest, manager, owner: q.agent,
    actor: q.delegate, grant, displayNameDigest: digest({ displayName: q.displayName }),
    method, resource: 'agent.profile', field: 'displayName', uses: 1, expires: q.expires });
}

// The runtime never accepts arbitrary signing bytes, even from the private
// service. Both ends reconstruct the purpose before requesting a signature.
export function privateCustodyPort(service: AccountService, scopeSettings = settings): PrivateAgentPorts['custodian'] {
  return async subject => ({
    cSub: await service.initialSigner(principal.parse(subject)),
    async sign(digest, intent) {
      if (messageFor(subject, intent, Math.floor(Date.now() / 1000), scopeSettings) !== digest) throw Error('private_scope');
      return service.approve(subject, intent);
    },
  });
}
