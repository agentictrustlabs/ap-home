// Spec 448 rule 4. Exercise runUnderMandate's principal and required audit wrappers, the
// Home caveat builder and A2aTaskDO routes. Storage, chain observations and delivery are local.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createRequiredAuditSink } from '@agenticprimitives/audit';
import { ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { planDigest } from '@agenticprimitives/orchestration';
import type { DelegationWireV1 } from '@agenticprimitives/a2a';
import type { HarnessDeps, HarnessEnv, HarnessRunInput } from '../src/harness-run.js';
import { assertPlanBound, mandateCaveats } from '../../home/src/home/mandate-caveats.js';
import { observedActReads, testAuthorityEnv } from './helpers/observed-chain.js';
import {
  MANDATE_USE_CLAIM_PATH as CLAIM, MANDATE_USE_BEGIN_PATH as BEGIN,
  MANDATE_USE_COMPLETE_PATH as COMPLETE, MANDATE_USE_RELEASE_PATH as RELEASE,
} from '../src/mandate-use-ledger.js';

vi.stubEnv('A2A_SESSION_SECRET', 'ab'.repeat(32));
const offline = async (): Promise<never> => { throw new Error('offline test'); };
vi.stubGlobal('fetch', offline);
afterAll(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const { runUnderMandate, askReplyFor, harnessEnforcers } = await import('../src/harness-run.js');
const { A2aTaskDO } = await import('../src/a2a-task-do.js');

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as const;
const person = address(1);
const runtime = address(2);
const args = { sender: person, recipient: address(3), message: 'fixture' };
const step = { id: 'step', toolId: 'messaging.direct.send', args };
const plan = { steps: [step] };

async function fixture() {
  const paths: string[] = [];
  const deliveries: string[] = [];
  const records = new Map<string, unknown>();
  const storage = {
    async get(k: string) { return structuredClone(records.get(k)); },
    async put(k: string, v: unknown) { records.set(k, structuredClone(v)); },
    async delete(k: string) { return records.delete(k); },
  };
  const authorityReads = observedActReads({ isValidSig: () => true });
  const marker = 'fixture-internal-marker';
  const task = new A2aTaskDO({ storage } as unknown as DurableObjectState, {
    ...testAuthorityEnv, A2A_INTERNAL_MARKER: marker, A2A_CUSTODY_BRIDGE_SECRET: marker,
  } as ConstructorParameters<typeof A2aTaskDO>[1], { authorityReads });
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      async fetch(req: Request) {
        expect(name).toBe(person);
        const path = new URL(req.url).pathname;
        paths.push(path);
        if (unavailable && path === BEGIN) return new Response(null, { status: 503 });
        return task.fetch(req);
      },
    }),
  };
  let unavailable = false;
  const env: HarnessEnv = {
    ...testAuthorityEnv, HARNESS_AGENT_SA: runtime, A2A_INTERNAL_MARKER: marker,
    A2A_TASKS: namespace as unknown as DurableObjectNamespace,
    DIGEST_BINDING_ENFORCER: address(11), TIMESTAMP_ENFORCER: address(12), ALLOWED_TARGETS_ENFORCER: address(13),
    ALLOWED_METHODS_ENFORCER: address(14), VALUE_ENFORCER: address(15), PAYMENT_ENFORCER: address(16),
  };
  const deps: HarnessDeps = {
    authorityReads, readContract: offline, getCode: offline, executeAsServiceSa: offline,
    audit: { write: async () => {} }, decisionAudit: createRequiredAuditSink(async () => ({ stored: true })),
    sendDirectMessage: async ({ bodyText }) => { deliveries.push(bodyText); return { ok: true, messageId: 'record' }; },
  };
  const input: HarnessRunInput = {
    intent: { goal: 'send a message' }, plan, runRef: 'original',
    person, addressee: person, session: 'fixture', presented: null, mcpInvoke: offline,
  };
  const { result } = await runUnderMandate(env, deps, input);
  expect(result.outcome, result.error).toBe('authority-required');
  const reply = await askReplyFor(env, { intent: input.intent, addressee: person, result, deps });
  if (reply.kind !== 'authority_required') throw new Error(`unexpected reply ${reply.kind}`);
  expect(reply.requirement.planDigest).toEqual(await planDigest(result.plan));
  const enforcers = harnessEnforcers(env);
  assertPlanBound(reply.requirement, enforcers.digestBinding);
  const presented: DelegationWireV1 = {
    delegator: reply.delegator, delegate: reply.delegate, authority: ROOT_AUTHORITY,
    caveats: mandateCaveats(reply.requirement, { ...enforcers }), salt: '7', signature: `0x${'11'.repeat(65)}`,
  };
  const run = async (override: Partial<HarnessRunInput> = {}) => (await runUnderMandate(env, deps, {
    ...input, presented, resume: { plan: result.plan, completed: [] }, ...override,
  })).result;
  return { run, paths, deliveries, deps, stopBegins: () => { unavailable = true; } };
}

describe('the runtime counts the signed off-chain step through the audit and principal wrappers', () => {
  it('binds the parked plan and records one effect across fresh verifier instances', async () => {
    const { run, paths, deliveries } = await fixture();
    for (const steps of [
      [{ ...step, args: { ...args, message: 'other' } }],
      [step, { ...step, id: 'additional' }],
    ]) {
      const changed = await run({ resume: { plan: { steps }, completed: [] } });
      expect(changed.outcome, changed.error).toBe('denied');
      expect(changed.error).toContain('plan-mismatch');
    }
    expect(paths).toEqual([]);
    const first = await run();
    expect(first.outcome, first.error).toBe('completed');
    expect(paths).toEqual([CLAIM, BEGIN, COMPLETE]);
    const retry = await run();
    expect(retry.outcome).toBe('suspended');
    expect(retry.prompt).toMatchObject({ kind: 'effect-uncertain', ledger: 'done' });
    const next = await run({ runRef: 'another', resume: undefined });
    expect(next.outcome).toBe('denied');
    expect(next.error).toContain('mandate-already-used');
    expect(deliveries).toEqual(['fixture']);
  });

  it('parks without acting when the task object cannot confirm the start', async () => {
    const { run, paths, deliveries, stopBegins } = await fixture();
    stopBegins();
    const result = await run();
    expect(result.outcome, result.error).toBe('suspended');
    expect(paths).toContain(BEGIN);
    expect(paths).not.toContain(COMPLETE);
    expect(deliveries).toEqual([]);
  });

  it('releases a known pre-effect refusal and lets the same run finish once', async () => {
    const { run, paths, deliveries, deps } = await fixture();
    const deliver = deps.sendDirectMessage;
    delete deps.sendDirectMessage;
    await run();
    expect(paths).toContain(RELEASE);
    expect(deliveries).toEqual([]);
    deps.sendDirectMessage = deliver;
    const retry = await run();
    expect(retry.outcome, retry.error).toBe('completed');
    expect(deliveries).toEqual(['fixture']);
    expect(paths.at(-1)).toBe(COMPLETE);
  });
});
