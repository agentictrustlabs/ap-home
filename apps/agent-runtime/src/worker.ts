/**
 * The Worker's entry: index.ts, with each handler and object given its harness settings by name (harness-settings.ts).
 * A class that reads a harness setting is listed here; a name exported here takes the place of index.ts's own.
 */
import app, * as all from './index.js';
import type { Env } from './index.js';
import { settled, withHarnessSettings } from './harness-settings.js';

export * from './index.js';
export const SessionStoreDO = settled(all.SessionStoreDO);
export const A2aTaskDO = settled(all.A2aTaskDO);
export const InteractionsDO = settled(all.InteractionsDO);
export const HuddleRoomDO = settled(all.HuddleRoomDO);
export const PresenceDO = settled(all.PresenceDO);
export const ProviderMeterDO = settled(all.ProviderMeterDO);
export const AuditChainDO = settled(all.AuditChainDO);
export const ExperimentDO = settled(all.ExperimentDO);
export const ChainSends = settled(all.ChainSends);
export const HarnessApprovalWorkflow = settled(all.HarnessApprovalWorkflow);

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, withHarnessSettings(env), ctx),
  email: (message: Parameters<typeof app.email>[0], env: Env) => app.email(message, withHarnessSettings(env)),
  queue: (batch: MessageBatch<unknown>, env: Env) => app.queue(batch, withHarnessSettings(env)),
  scheduled: (controller: ScheduledController, env: Env, ctx: ExecutionContext) => app.scheduled(controller, withHarnessSettings(env), ctx),
};
