// Spec 470. Private service binding. Never expose a public fetch endpoint,
// a deployment port, a raw signing endpoint or a caller-selected object ID.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { checkedPersonReply, personInteraction, type PersonAccessGate as PersonAccess, type PersonInteraction } from '@ap-home/shared/person-access';
import { appRecordRequest, type AppCarryRequest, type AppRecordReply, type AppRecordRequest, type ReservedAppRecords } from '@ap-home/shared/app-access';
import { appRequestIsSigned } from './reserved-apps.js';
import type { PrivateAgentGate } from '@ap-home/shared/private-agent';
import { createPrivateAgentGate } from './private-agent-gate.js';
import { pinnedEpoch } from './private-agent-reader.js';
import { privateAgentStorage, type PrivateAgentStorageEnv } from './private-agent-storage.js';
import { privateSettings, privateCustodyPort, type AccountService } from './private-agent-ap1.js';
import { membershipSql } from './organization-member-sql.js';

type Env = PrivateAgentStorageEnv & {
  PRIVATE_AGENT_ESTATE: string;
  PRIVATE_WORKSPACE_CLIENTS?: string;
  /** Spec 471: the apps a person may let keep their records before deployment. Absent: none. */
  PRIVATE_APPS?: string;
  PRIVATE_AGENT_ACCOUNT: AccountService;
  PRIVATE_AGENTS: DurableObjectNamespace<PrivateAgentDO>;
};
// Do not change the ledger name on a policy update. Existing identities and
// withdrawals must never appear absent because the deployment pins changed.
const station = 'private-personal-agents-v1';
type Query<K extends keyof PrivateAgentGate> = Parameters<NonNullable<PrivateAgentGate[K]>>[0];

export class PrivateAgentDO extends DurableObject<Env> {
  #gate: PrivateAgentGate & PersonAccess & ReservedAppRecords;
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
      ...(env.PRIVATE_WORKSPACE_CLIENTS && { workspace: { town: settings.town,
        epoch: pinnedEpoch(settings.chainId) ?? '', clients: env.PRIVATE_WORKSPACE_CLIENTS } }),
      ...(env.PRIVATE_APPS && { apps: env.PRIVATE_APPS }),
      ...privateAgentStorage(env, sql, settings, reader),
    });
  }
  workspace(q: Query<'workspace'>) { return this.#gate.workspace!(q); }
  interact(q: PersonInteraction) { return this.#gate.interact(q); }
  apps(q: Query<'apps'>) { return this.#gate.apps!(q); }
  appRecord(q: AppRecordRequest) { return this.#gate.appRecord(q); }
  appCarry(q: AppCarryRequest) { return this.#gate.appCarry(q); }
  open(q: Query<'open'>) { return this.#gate.open(q); }
  state(q: Query<'state'>) { return this.#gate.state(q); }
  act(q: Query<'act'>) { return this.#gate.act(q); }
  archive(q: Query<'archive'>) { return this.#gate.archive!(q); }
}
export default class HomePrivateAgent extends WorkerEntrypoint<Env> implements PrivateAgentGate {
  get #station() { return this.env.PRIVATE_AGENTS.getByName(station); }
  workspace(q: Query<'workspace'>) { return this.#station.workspace(q); }
  apps(q: Query<'apps'>) { return this.#station.apps(q); }
  open(q: Query<'open'>) { return this.#station.open(q); }
  state(q: Query<'state'>) { return this.#station.state(q); }
  // Home may maintain a session. Only the person runtime binding may
  // operate on records or grants, even if a legacy Home calls this directly.
  async act(q: Query<'act'>) {
    if (q?.command?.action !== 'summary' && q?.command?.action !== 'logout') return null;
    return this.#station.act(q);
  }
  archive(q: Query<'archive'>) { return this.#station.archive(q); }
}

// Bound to the person runtime only. It cannot mint a login or read archives.
export class PersonAccessGate extends WorkerEntrypoint<Env> implements PersonAccess, ReservedAppRecords {
  // Spec 471. Unsigned traffic stops here: the station also serves every private sign-in. It checks everything again.
  async appRecord(raw: AppRecordRequest): Promise<AppRecordReply | null> {
    try {
      const q = appRecordRequest.parse(raw);
      return await appRequestIsSigned(q, this.env.PRIVATE_APPS, Math.floor(Date.now() / 1000))
        ? await this.env.PRIVATE_AGENTS.getByName(station).appRecord(q) : { refused: 'not_allowed' };
    } catch { return null; }
  }
  appCarry(q: AppCarryRequest) { return this.env.PRIVATE_AGENTS.getByName(station).appCarry(q); }
  async interact(q: PersonInteraction) {
    try {
      const input = personInteraction.parse(q);
      const response = await this.env.PRIVATE_AGENTS.getByName(station).interact(input);
      const reply = checkedPersonReply(input.command, response);
      if (reply && 'op' in reply) {
        const cmd = input.command;
        if (reply.op === 'ask.begin' && (cmd.op !== reply.op || !!reply.note !== !!cmd.noteId)) return null;
        if (reply.op === 'ask.stage' && (cmd.op !== reply.op || cmd.proposalId !== reply.proposalId)) return null;
      }
      return reply;
    } catch { return null; }
  }
}
