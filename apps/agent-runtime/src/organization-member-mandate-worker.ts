// Spec 470. Admission of a new association is available only to the decision service.
// The church and signer bindings have no mandate write path.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { operatorChain, verifiedBlockClient, type OperatorChainEnv } from './evidence/operator-chain.js';
import type { OrganizationMemberAuthorityPorts } from './organization-member-authority.js';
import type { MembershipMandateInput } from './organization-member-decisions.js';
import { membershipAskMandates, membershipAskSettings, type MembershipAskEvidence } from './organization-member-mandate.js';
import { pilot } from './organization-member-providers.js';

interface Env extends Pick<OperatorChainEnv, 'RPC_URL' | 'TOWN_FINALITY'> {
  ORGANIZATION_MEMBER_PILOT: string;
  ORGANIZATION_MEMBER_ASK: string;
  ASK_EVIDENCE: MembershipAskEvidence;
}

function service(env: Env) {
  try {
    const p = pilot.parse(JSON.parse(env.ORGANIZATION_MEMBER_PILOT));
    const c = membershipAskSettings.parse(JSON.parse(env.ORGANIZATION_MEMBER_ASK));
    return membershipAskMandates(p, c, env.ASK_EVIDENCE, async () => {
      const port = operatorChain({ RPC_URL: env.RPC_URL, TOWN_FINALITY: env.TOWN_FINALITY, TOWN_EPOCH: c.townEpoch }, p.chainId);
      if ((await port.getBlock({ blockNumber: 0n })).hash !== c.genesisHash) throw Error('membership_chain_refused');
      return verifiedBlockClient(port);
    }, () => Math.floor(Date.now() / 1000));
  } catch { throw Error('membership_ask_unconfigured'); }
}

type Scope = Parameters<OrganizationMemberAuthorityPorts['readMandate']>[0];

export class MembershipAskRead extends WorkerEntrypoint<Env> {
  readMandate(scope: Scope) { return service(this.env).readMandate(scope); }
}

export class MembershipAskBind extends WorkerEntrypoint<Env> {
  bindMandate(input: MembershipMandateInput) { return service(this.env).bindMandate(input); }
  readMandate(scope: Scope) { return service(this.env).readMandate(scope); }
}
