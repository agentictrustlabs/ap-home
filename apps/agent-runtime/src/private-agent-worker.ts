// Spec 470. Private service binding. Never expose a public fetch endpoint,
// a deployment port, a raw signing endpoint or a caller-selected object ID.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { PrivateAgentGate } from '@ap-home/shared/private-agent';
import { createPrivateAgentGate } from './private-agent-gate.js';
import { privateAgentStorage, type PrivateAgentStorageEnv } from './private-agent-storage.js';
import { privateSettings, privateCustodyPort, type AccountService } from './private-agent-ap1.js';
import { membershipSql } from './organization-member-sql.js';

type Env = PrivateAgentStorageEnv & {
  PRIVATE_AGENT_ESTATE: string;
  PRIVATE_AGENT_ACCOUNT: AccountService;
  PRIVATE_AGENTS: DurableObjectNamespace<PrivateAgentDO>;
};
// Do not change the ledger name on a policy update. Existing identities and
// withdrawals must never appear absent because the deployment pins changed.
const station = 'private-personal-agents-v1';
type Query<K extends keyof PrivateAgentGate> = Parameters<NonNullable<PrivateAgentGate[K]>>[0];

export class PrivateAgentDO extends DurableObject<Env> {
  #gate: PrivateAgentGate;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.id.equals(env.PRIVATE_AGENTS.idFromName(station))) throw Error('private_agent_station');
    const sql = membershipSql(ctx.storage);
    const settings = privateSettings(env.PRIVATE_AGENT_ESTATE);
    const reader = env.PRIVATE_AGENT_ACCOUNT;
    if (!reader) throw Error('private_account_binding_required');
    this.#gate = createPrivateAgentGate({
      ...settings, now: () => Math.floor(Date.now() / 1000), sql, reader,
      custodian: privateCustodyPort(reader, settings),
      ...privateAgentStorage(env, sql, settings, reader),
    });
  }
  open(q: Query<'open'>) { return this.#gate.open(q); }
  state(q: Query<'state'>) { return this.#gate.state(q); }
  act(q: Query<'act'>) { return this.#gate.act(q); }
  archive(q: Query<'archive'>) { return this.#gate.archive!(q); }
}
export default class HomePrivateAgent extends WorkerEntrypoint<Env> implements PrivateAgentGate {
  get #station() { return this.env.PRIVATE_AGENTS.getByName(station); }
  open(q: Query<'open'>) { return this.#station.open(q); }
  state(q: Query<'state'>) { return this.#station.state(q); }
  act(q: Query<'act'>) { return this.#station.act(q); }
  archive(q: Query<'archive'>) { return this.#station.archive(q); }
}
