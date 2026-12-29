// A named, private RPC service of the estate runtime. The binding
// cannot return a secret or sign caller-provided bytes. No public handler.
import { personHomeAt } from '@ap-home/shared/person-access';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { chainedAuditSinkFor } from './audit-chain.js';
import { custodyDerivationOpts, type AkcsEnv } from './akcs.js';
import { deriveSubjectCustodian } from './custody-oidc.js';
import { custodyIdentity } from './private-agent-principal.js';
import { privateAgentCustodian } from './private-agent-custodian.js';
import { principal, purpose, messageFor, privateSettings, type AccountService } from './private-agent-ap1.js';
import { createPrivateAgentReader } from './private-agent-reader.js';
import { registeredWorkspaceMembership, workspaceAcceptance, workspaceInvitation, workspaceInvitationQuery,
  type WorkspaceAcceptance, type WorkspaceInvitationQuery } from './workspace-invitation.js';
import { accountClient, bridgeEnvToProcessEnv, callInteractionsInternal, type Env } from './index.js';

type Subject = Parameters<AccountService['initialSigner']>[0];
type Query<K extends keyof AccountService> = Parameters<NonNullable<AccountService[K]>>[0];
function bound(env: Env & AkcsEnv) {
  const s = privateSettings(env.ESTATE_ID);
  if (env.FEDERATED_HOME_ORIGIN !== s.issuer ||
      env.CHAIN_ID !== String(s.chainId) || env.DEMO_SSO_AUD !== s.audience ||
      env.AGENT_ACCOUNT_FACTORY?.toLowerCase() !== s.factory || env.DELEGATION_MANAGER?.toLowerCase() !== s.manager ||
      env.TIMESTAMP_ENFORCER?.toLowerCase() !== s.enforcers.timestamp ||
      env.ALLOWED_METHODS_ENFORCER?.toLowerCase() !== s.enforcers.allowedMethods ||
      env.ALLOWED_TARGETS_ENFORCER?.toLowerCase() !== s.enforcers.allowedTargets ||
      env.AKCS_TENANT_ID !== env.ESTATE_ID || !env.RPC_URL || !env.TOWN_FINALITY)
    throw Error('private_account_scope');
  return s;
}
export async function ap1Signer(env: Env, raw: Subject) {
  bound(env);
  const subject = principal.parse(raw);
  // Only the host estate's existing subject provider may be used. When
  // upgraded to dedicated or managed custody it keeps the strict adapter.
  bridgeEnvToProcessEnv(env);
  if (env.A2A_CUSTODY_KMS_BACKEND !== 'local-aes' || env.A2A_ALLOW_LOCAL_MASTER_KEY !== 'true')
    return privateAgentCustodian(env, subject);
  // Development estates, with the same explicit subject root and derivation
  // as /custody/oidc/resolve. No general-purpose signer crosses this RPC.
  const auditSink = chainedAuditSinkFor(env);
  if (!auditSink || !env.A2A_INTERNAL_MARKER?.trim() || !env.A2A_CUSTODY_ROOT_KEY ||
      env.A2A_KMS_BACKEND !== 'agentic-kms' || env.A2A_RELAYER_KMS_BACKEND !== 'agentic-kms')
    throw Error('private_custody_unavailable');
  return deriveSubjectCustodian(custodyIdentity(subject), env.A2A_CUSTODY_ROOT_KEY, {
    ...custodyDerivationOpts(env), auditSink, rotation: subject.rotation,
  });
}

export class HomePrivateAgentAccount extends WorkerEntrypoint<Env> implements AccountService {
  #reader() {
    const settings = bound(this.env);
    return createPrivateAgentReader(this.env, settings);
  }
  state(input: Query<'state'>) { return this.#reader().state(input); }
  describe(input: Query<'describe'>) { return this.#reader().describe(input); }
  verify(input: Query<'verify'>) { return this.#reader().verify(input); }
  verifyAt(input: Query<'verify'>) { return this.#reader().verifyAt!(input); }
  verifyPairAt(first: Query<'verify'>, second: Query<'verify'>) { return this.#reader().verifyPairAt!(first, second); }
  async workspaceInvitation(input: WorkspaceInvitationQuery) {
    try {
      const q = workspaceInvitationQuery.parse(input);
      if (!registeredWorkspaceMembership(this.env, q) || await this.#reader().state(q.owner) !== 'undeployed') return null;
      const result = await callInteractionsInternal(this.env, q.governor, 'internal.member.workspaceInvitation', q);
      if (result.ok !== true) return null;
      const invitation = workspaceInvitation.parse(result.invitation);
      const w = invitation.memberAccessDelegation;
      return w.delegator === q.governor && w.delegate === q.owner &&
        invitation.expiresAt > Date.now() / 1000 ? invitation : null;
    } catch { return null; }
  }
  async workspaceAccept(input: WorkspaceAcceptance) {
    try {
      bound(this.env);
      const q = workspaceAcceptance.parse(input);
      if (!registeredWorkspaceMembership(this.env, q)) return false;
      const result = await callInteractionsInternal(this.env, q.governor, 'internal.member.workspaceAccept', q);
      return result.ok === true && result.accepted === true;
    } catch { return false; }
  }
  async initialSigner(subject: Subject) {
    try { return (await ap1Signer(this.env, subject)).cSub; }
    catch { throw Error('private_signer_unavailable'); }
  }
  async approve(raw: Subject, input: Parameters<AccountService['approve']>[1]) {
    try {
      const subject = principal.parse(raw), intent = purpose.parse(input);
      const now = () => Math.floor(Date.now() / 1000);
      const settings = bound(this.env);
      if (intent.kind === 'profile' && this.env.INTERACTIONS_SERVICE_SA?.toLowerCase() !== personHomeAt(settings.issuer, settings.chainId)?.issuer)
        throw Error('private_profile_delegate');
      if (intent.kind === 'workspace-member' || (intent.kind === 'workspace' && intent.proof.membership)) {
        const { client, owner } = intent.proof;
        if (!registeredWorkspaceMembership(this.env, { owner, governor: client.governor,
          workspace: client.workspace, client_id: client.client_id })) throw Error('workspace_client_refused');
      }
      const digest = messageFor(subject, intent, now(), settings);
      const key = await ap1Signer(this.env, subject);
      const reader = this.#reader();
      const [owner, state] = await Promise.all([
        accountClient(this.env).getAddressForAgentAccount({ custodians: [key.cSub], salt: 0n }),
        reader.state(intent.agent),
      ]);
      if (state !== 'undeployed' || owner.toLowerCase() !== intent.agent ||
          messageFor(subject, intent, now(), settings) !== digest) throw Error('private_signing_scope');
      return await key.sign(digest);
    } catch { throw Error('private_request_refused'); }
  }
}

// Vault can check account state and the approved signature. This binding
// cannot resolve identities, prepare deployment plans or sign anything.
export class HomePrivateAgentProof extends WorkerEntrypoint<Env> {
  state(input: Query<'state'>) {
    return createPrivateAgentReader(this.env, bound(this.env)).state(input);
  }
  verify(input: Query<'verify'>) {
    return createPrivateAgentReader(this.env, bound(this.env)).verify(input);
  }
}
