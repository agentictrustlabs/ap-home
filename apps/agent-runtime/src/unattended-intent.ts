// Spec 448 rule 5. Home knows which channel delivered the words. The orchestration
// package owns how marked parts reach the planner, admission and the outbound gate.
import { carriesThirdParty, markThirdParty, type Intent, type RunDoorV1 } from '@agenticprimitives/orchestration';
import type { HarnessRunCheckpointV1 } from './harness-runs.js';

export function markArrival(intent: Intent): Intent {
  const ctx = intent.context;
  if (ctx?.untrustedArrival === undefined || intent.provenance?.context?.untrustedArrival) return intent;
  return markThirdParty(intent, { kind: 'trigger', ...(typeof ctx.trigger === 'string' ? { from: ctx.trigger } : {}) },
    { context: ['untrustedArrival'] });
}

export function triggerIntent(agent: string, row: { triggerId: string; ask: string }, context: Record<string, unknown>): Intent {
  const { connectorItems, connector, ...rest } = context;
  const arrival = connectorItems ?? (Object.keys(rest).length ? rest : undefined);
  return markArrival({
    goal: row.ask,
    context: { addressee: agent, asker: agent, trigger: row.triggerId,
      ...(connector !== undefined ? { connector } : {}),
      ...(arrival !== undefined ? { untrustedArrival: arrival } : {}) },
  });
}

export function agentIntent(input: {
  agent: string; addressee: string; ask: string; context?: Record<string, unknown>; intent?: Intent; door?: RunDoorV1;
}): Intent {
  // A specialist handoff uses the signed intent verbatim. A supplied arrival still needs its source.
  if (input.intent) return markArrival(input.intent);
  const intent = markArrival({ goal: input.ask, context: { ...input.context, addressee: input.addressee, asker: input.agent } });
  const channel = input.door?.kind === 'channel-mention';
  if (!channel && input.agent.toLowerCase() === input.addressee.toLowerCase()) return intent;
  return markThirdParty(intent, channel ? { kind: 'message' } : { kind: 'agent', from: input.agent },
    { goal: true, context: Object.keys(input.context ?? {}) });
}

type Origin = Pick<HarnessRunCheckpointV1, 'intent' | 'trigger' | 'outsider' | 'origin'>;

/** Claiming work changes who may continue it, never who wrote the original request. */
export function checkpointIntent(stored: Origin | null | undefined, fallback: Intent): Intent {
  if (!stored) return markArrival(fallback);
  const saved = stored.intent && markArrival(stored.intent);
  if (saved?.provenance?.goal) return saved;
  const intent = saved ?? fallback;
  if (stored.trigger) {
    // A new schedule without an arrival carries its own trigger id. Older rows lost the
    // original context. Never assume their flattened message was written by a person.
    if (saved && (saved.context?.trigger === stored.trigger.id || carriesThirdParty(saved))) return saved;
    return markThirdParty(intent, { kind: 'trigger', from: stored.trigger.id });
  }
  if (stored.origin?.stepId) return markThirdParty(intent, { kind: 'plan-step' });
  if (stored.outsider) return markThirdParty(intent, { kind: 'agent', from: stored.outsider.agent });
  return saved && carriesThirdParty(saved) ? saved : markArrival(fallback);
}
