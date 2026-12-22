// Spec 448 rule 5. Use Home's actual trigger/continuation paths and the installed loop.
// Substitute a deterministic plan, in-memory checkpoint storage and no external writers.
import { describe, expect, it, vi } from 'vitest';
import { InputRequired, carriesThirdParty, intentForPlanner, principalWordsOf, runIntent,
  type Intent, type RunIntentOpts, type RunResult } from '@agenticprimitives/orchestration';
import { memoryRunStoreCall, runStoreOver } from '@agenticprimitives/service-host';
import { agentIntent, checkpointIntent, triggerIntent } from '../src/unattended-intent.js';

const agent = '0x1111111111111111111111111111111111111111';
const peer = '0x2222222222222222222222222222222222222222';
const row = { agent, triggerId: 'meeting', ask: 'Prepare the agenda', playbookDigest: 'fixture' } as const;
const fallback = { goal: row.ask, context: { addressee: agent, asker: agent } };
const store = runStoreOver(memoryRunStoreCall());
const send = vi.fn();
const planned: Intent[] = [];
vi.mock('../src/harness-runs.js', async (original) => ({
  ...await original<typeof import('../src/harness-runs.js')>(), runStoreFor: () => store,
}));
vi.mock('../src/run-records.js', async (original) => ({
  ...await original<typeof import('../src/run-records.js')>(), putRecord: async () => undefined,
}));
vi.mock('../src/run-export.js', async (original) => ({
  ...await original<typeof import('../src/run-export.js')>(), exportRun: async () => ({}),
}));
vi.mock('../src/harness-run.js', async (original) => ({
  ...await original<typeof import('../src/harness-run.js')>(),
  async runUnderMandate(_env: unknown, _deps: unknown, input: Pick<RunIntentOpts, 'resume' | 'supplied'> & { intent: Intent }) {
    const result = await runIntent(input.intent, {
      planner: { async plan({ intent }) {
        planned.push(intent);
        return { steps: [
          { id: 'read', toolId: 'fixture.ask', args: {} },
          { id: 'send', toolId: 'fixture.send', args: { to: 'meeting' }, after: ['read'] },
        ] };
      } },
      tools: [{ id: 'fixture.ask', description: 'request data' },
        { id: 'fixture.send', description: 'share agenda', outbound: true, inputSchema: { type: 'object', properties: { to: {} } } }],
      resume: input.resume, supplied: input.supplied,
      invoke: async (toolId) => {
        if (toolId === 'fixture.send') return send();
        if (!input.supplied?.length) throw new InputRequired({ kind: 'data', prompt: 'What time?', stepRef: 'read', toolId, fields: [{ name: 'text', label: 'Time', type: 'text' }] });
        return {};
      },
    });
    expect(result.outcome, result.error).toBe('suspended');
    return { result, events: [], presentedRefs: [], tools: [] };
  },
  async askReplyFor(_env: unknown, { result }: { result: RunResult }) {
    return result.outcome === 'suspended' ? { kind: 'prompt', prompt: result.prompt } : { kind: 'done' };
  },
}));

const { runUnattendedAsk } = await import('../src/index.js');
describe('Home unattended provenance (A1202-H-5)', () => {
  it.each([
    { connector: 'google-gmail', connectorItems: [{ subject: 'meeting' }] },
    { connector: 'google-calendar', connectorItems: [{ summary: 'meeting' }] },
    { payload: { event: 'meeting' } }, { event: { name: 'meeting' } }, { message: { text: 'meeting' } },
  ])('keeps an arrival separate through a steward claim', (context) => {
    const intent = triggerIntent(agent, row, context);
    expect(principalWordsOf(intent)).toBe(row.ask);
    const restored = checkpointIntent({ trigger: { id: row.triggerId, playbookDigest: 'fixture' },
      intent: JSON.parse(JSON.stringify(intent)) }, fallback);
    expect(restored).toEqual(intent);
    expect(restored.provenance?.context?.untrustedArrival).toEqual({ kind: 'trigger', from: row.triggerId });
    expect(intentForPlanner(restored).context?.untrustedArrival).toBeUndefined();
  });

  it('marks arrivals on supplied intents and leaves a correctly marked handoff unchanged', () => {
    const input = { agent, addressee: agent, ask: row.ask, intent: { goal: row.ask, context: { untrustedArrival: 'meeting' } } };
    const marked = agentIntent(input);
    expect(carriesThirdParty(marked)).toBe(true);
    expect(agentIntent({ ...input, intent: marked })).toBe(marked);
    expect(agentIntent({ ...input, intent: fallback })).toBe(fallback);
  });

  it('keeps a direct request and a schedule without arrivals clean', () => {
    expect(carriesThirdParty(agentIntent({ agent, addressee: agent, ask: row.ask }))).toBe(false);
    const scheduled = triggerIntent(agent, row, {});
    expect(carriesThirdParty(checkpointIntent({ trigger: { id: row.triggerId, playbookDigest: 'fixture' }, intent: scheduled }, fallback))).toBe(false);
  });

  it('keeps external messages, old trigger rows and assigned steps out of principal words', () => {
    const request = { agent, addressee: agent, ask: row.ask };
    const sources = [
      agentIntent({ ...request, agent: peer }),
      agentIntent({ ...request, door: { kind: 'channel-mention' }, context: { topicTitle: 'meeting' } }),
      checkpointIntent({ trigger: { id: 'old', playbookDigest: 'fixture' } }, fallback),
      checkpointIntent({ outsider: { agent: peer, surface: 'a2a-standard' } }, fallback),
      checkpointIntent({ origin: { stepId: 'meeting', principal: agent, endeavorId: 'work' } }, fallback),
    ];
    for (const intent of sources) {
      expect(carriesThirdParty(intent)).toBe(true);
      expect(principalWordsOf(intent)).toBe('');
    }
  });

  it('frames the arrival for grounded composition while leaving the mandate intent unchanged', async () => {
    const { askReplyFor } = await vi.importActual<typeof import('../src/harness-run.js')>('../src/harness-run.js');
    const intent = triggerIntent(agent, row, { payload: { subject: 'agenda' } });
    const original = JSON.stringify(intent);
    const seen: Intent[] = [];
    const result = await runIntent(intent, {
      planner: { async plan() { return { steps: [{ toolId: 'fixture.read', args: {} }] }; } },
      tools: [{ id: 'fixture.read', description: 'read' }],
      invoke: async () => ({ title: 'Agenda' }),
    });
    const env = { CHAIN_ID: '34348', RPC_URL: 'https://fixture.invalid' } as Parameters<typeof askReplyFor>[0];
    await askReplyFor(env, { intent, result, addressee: agent, composer: {
      async compose(input) { seen.push(input.intent); return 'Agenda'; },
    } });
    expect(seen.length).toBeGreaterThan(0);
    for (const shown of seen) expect(shown).toEqual(intentForPlanner(intent));
    expect(JSON.stringify(intent)).toBe(original);
  });

  it('refuses a peer answer if the waiting checkpoint has no plan', async () => {
    const now = Date.now();
    await store.save({
      runRef: 'missing-plan', message: row.ask, addressee: agent, asker: agent, supplied: [], presented: [],
      thread: 'missing', threadPeer: peer, awaiting: { stepRef: 'read', kind: 'data', prompt: 'Time?', expiresAt: now + 60000 },
      createdAt: now, updatedAt: now, expiresAt: now + 60000,
    });
    const before = planned.length;
    const env = { CHAIN_ID: '34348', RPC_URL: 'https://fixture.invalid' } as Parameters<typeof runUnattendedAsk>[0];
    const outcome = await runUnattendedAsk(env, { ...row, kind: 'message' }, 'missing-reply',
      { message: { thread: 'missing', from: peer, text: '10 am' } });
    expect(outcome).toMatchObject({ outcome: 'failed', runRef: 'missing-plan' });
    expect(planned).toHaveLength(before);
  });

  it('parks an incoming message, accepts peer data on its thread and parks again before the outbound action', async () => {
    const env = { CHAIN_ID: '34348', RPC_URL: 'https://fixture.invalid' } as Parameters<typeof runUnattendedAsk>[0];
    const trigger = { ...row, kind: 'message' as const };
    const message = { thread: 'agenda', from: peer, text: 'Schedule the meeting' };
    const first = await runUnattendedAsk(env, trigger, 'agenda-first', { message });
    expect(first.outcome).toBe('parked');
    const prior = await store.load(agent, first.runRef);
    expect(prior?.awaiting?.kind).toBe('data');
    expect(prior?.executed?.untrustedSeen).toBe(true);
    expect(prior?.intent).toMatchObject({ goal: row.ask, provenance: { context: { untrustedArrival: { kind: 'trigger' } } } });
    expect(planned[0]?.context?.untrustedArrival).toBeUndefined();
    const again = await runUnattendedAsk(env, trigger, 'agenda-second', { message: { ...message, text: '10 am' } });
    expect(again).toMatchObject({ outcome: 'parked', runRef: first.runRef });
    const next = await store.load(agent, first.runRef);
    expect(next?.intent).toEqual(prior?.intent);
    expect(next?.awaiting?.kind).toBe('confirmation');
    expect(next?.executed?.untrustedSeen).toBe(true);
    expect(next?.supplied[0]?.data).toMatchObject({ text: '10 am' });
    expect(send).not.toHaveBeenCalled();
  });
});
