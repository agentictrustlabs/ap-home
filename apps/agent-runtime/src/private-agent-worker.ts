// Spec 470. Private service binding. Never expose a public fetch endpoint,
// a deployment port, a raw signing endpoint or a caller-selected object ID.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { PrivateAgentGate } from '@ap-home/shared/private-agent';
import { createPrivateAgentGate, type PrivateAgentPorts } from './private-agent-gate.js';
import { privateAgentVault, type PrivateAgentKeys, type PrivateAgentStorage } from './private-agent-vault.js';
import { privateAgentCustodian, type PrivateCustodyEnv } from './private-agent-custodian.js';
import { membershipSql } from './organization-member-sql.js';

type GateSettings = Pick<PrivateAgentPorts, 'issuer' | 'audience' | 'chainId' | 'factory' | 'agreementDigest' | 'manager' | 'enforcers'>;
type Env = PrivateCustodyEnv & {
  PRIVATE_AGENT_SETTINGS: string;
  PRIVATE_AGENT_RECORDS: PrivateAgentStorage;
  PRIVATE_AGENT_KEYS: PrivateAgentKeys;
  PRIVATE_AGENT_READER: PrivateAgentPorts['reader'];
  PRIVATE_AGENT_RESOURCE: PrivateAgentPorts['resource'];
  PRIVATE_AGENTS: DurableObjectNamespace<PrivateAgentDO>;
};
const settings = (env: Env): GateSettings => JSON.parse(env.PRIVATE_AGENT_SETTINGS);
// Do not change the ledger name on a policy update. Existing identities and
// withdrawals must never appear absent because the deployment pins changed.
const station = 'private-personal-agents-v1';
type Query<K extends keyof PrivateAgentGate> = Parameters<PrivateAgentGate[K]>[0];

export class PrivateAgentDO extends DurableObject<Env> {
  #gate: PrivateAgentGate;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.id.equals(env.PRIVATE_AGENTS.idFromName(station))) throw Error('private_agent_station');
    const config = settings(env);
    this.#gate = createPrivateAgentGate({
      ...config, now: () => Math.floor(Date.now() / 1000), sql: membershipSql(ctx.storage),
      custodian: principal => privateAgentCustodian(env, principal),
      vault: privateAgentVault(config.chainId, env.PRIVATE_AGENT_RECORDS, env.PRIVATE_AGENT_KEYS),
      reader: env.PRIVATE_AGENT_READER, resource: env.PRIVATE_AGENT_RESOURCE,
    });
  }
  open(q: Query<'open'>) { return this.#gate.open(q); }
  state(q: Query<'state'>) { return this.#gate.state(q); }
  act(q: Query<'act'>) { return this.#gate.act(q); }
}
export class HomePrivateAgent extends WorkerEntrypoint<Env> implements PrivateAgentGate {
  get #station() { return this.env.PRIVATE_AGENTS.getByName(station); }
  open(q: Query<'open'>) { return this.#station.open(q); }
  state(q: Query<'state'>) { return this.#station.state(q); }
  act(q: Query<'act'>) { return this.#station.act(q); }
}

// Only the named HomePrivateAgent RPC entrypoint receives requests.
export default {};
