// REVIEW M-3: an OFF-CHAIN step handed to a specialist was never performed — the parent's own attempt held the shared slot
// when the specialist began, so the specialist parked and nothing ran. The hand-off is now ONE performance by the
// specialist on the parent's behalf: its `begin` takes the slot over from the parent run (atomically, once), its completion
// completes the parent's step, and a specialist that performs nothing hands the slot back.
// Through the REAL route: both runs' ledgers are `durableMandateUseLedger` over a namespace of REAL `A2aTaskDO`s (the
// principal's object, `/internal/mandate-use/*`), the REAL harness verifier, the REAL loop, `deriveMandate` +
// `handoffChildRequirement` + the member form. NEGATIVE TWIN: the reviewer's PoC (`performed: []`).
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, planDigest, planMembershipOf, NotPerformed, type ToolSpec, type PlanStep } from '@agenticprimitives/orchestration';
import { deriveMandate, intentDigest, buildDigestBindingCaveat, capabilityHandler, registerDefaultSubsetHandlers, hashDelegation, ROOT_AUTHORITY, CAPABILITY_RAR_TYPE, type Delegation, type EnforcerAddresses, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { delegationMandateVerifier } from '@agenticprimitives/harness';
import { observedActReads, observedChecksFrom, observedWireChecksFrom, observedFromReadContract } from './helpers/observed-chain.js';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { handoffChildRequirement, planMemberOfWire } = await import('../src/harness-run.js');
const { durableMandateUseLedger } = await import('../src/mandate-use-ledger.js');
const { A2aTaskDO } = await import('../src/a2a-task-do.js');
registerDefaultSubsetHandlers();

const MARKER = 'internal-marker-secret';
const ORG = '0x3d653cbab0c99b1513439758eb2eac2039caa6e1' as const;
const SPECIALIST = '0x0a60000000000000000000000000000000000009' as const;
const HOME = '0x0a60000000000000000000000000000000000002' as const;
const NOW = 1_800_000_000; const CHAIN = 34348; const DM = '0x0000000000000000000000000000000000000010' as const;
const E: EnforcerAddresses = { delegationManager: DM, timestamp: '0x0000000000000000000000000000000000000011', value: '0x0000000000000000000000000000000000000012', allowedTargets: '0x0000000000000000000000000000000000000022', allowedMethods: '0x0000000000000000000000000000000000000033', payment: '0x0000000000000000000000000000000000000044', digestBinding: '0x00000000000000000000000000000000000000d1' };
const checks = observedChecksFrom<Delegation>({ isRevoked: () => false, verifySignature: () => true, delegationDigest: (d: Delegation) => hashDelegation(d, CHAIN, DM) }, { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM });
const tools: ToolSpec[] = [{ id: 'org.addMember', description: 'add', capability: { id: 'organization.membership.add', action: 'add', resourceArg: 'org' }, risk: 'medium', inputSchema: { type: 'object', properties: { org: {}, member: {} } } }];
const intent = { goal: 'add sarah to the org', context: { org: ORG } };
const steps: PlanStep[] = [{ id: 's0', toolId: 'org.addMember', args: { org: ORG, member: 'sarah' } }];
const req: MandateRequirementV1 = { type: CAPABILITY_RAR_TYPE, actions: ['organization.membership.add'], locations: [ORG], intentDigest: intentDigest(intent), validAfter: NOW - 60, validUntil: NOW + 3600 };

/** A namespace of REAL task objects, one per name, each over its own in-memory storage. */
function taskNamespace() {
  const objects = new Map<string, InstanceType<typeof A2aTaskDO>>();
  const env = { RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM, A2A_INTERNAL_MARKER: MARKER, A2A_CUSTODY_BRIDGE_SECRET: MARKER } as never;
  const objectFor = (name: string) => {
    if (!objects.has(name)) {
      const m = new Map<string, unknown>();
      const storage = { async get(k: string) { return structuredClone(m.get(k)); }, async put(k: string, v: unknown) { m.set(k, structuredClone(v)); }, async delete(k: string) { return m.delete(k); }, async list() { return new Map(m); }, async setAlarm() {}, async getAlarm() { return null; }, async deleteAlarm() {} };
      objects.set(name, new A2aTaskDO({ storage } as never, env, { verifySignature: async () => true, isRevoked: async () => false, authorityReads: observedActReads({ isValidSig: () => true }, { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM }) }));
    }
    return objects.get(name)!;
  };
  return { idFromName: (n: string) => n, get: (id: string) => ({ fetch: (r: Request) => objectFor(id).fetch(r) }) } as unknown as DurableObjectNamespace;
}

async function scenario(opts: { specialist: 'performs' | 'not-performed' | 'crashes-after-handover'; deliveries?: number }) {
  const pd = await planDigest({ steps }) as `0x${string}`;
  const parentReq = { ...req, planDigest: pd };
  const parent: Delegation = { delegator: ORG, delegate: HOME, authority: ROOT_AUTHORITY, salt: 1n, signature: `0x${'ab'.repeat(65)}`, caveats: [...capabilityHandler.toCaveats(req, E), buildDigestBindingCaveat(E.digestBinding, 'intent', req.intentDigest), buildDigestBindingCaveat(E.digestBinding, 'plan', pd)] };
  const derived = deriveMandate({ parent, parentRequirement: parentReq, requirement: handoffChildRequirement(parentReq, NOW), grantee: SPECIALIST, enforcers: E, chainId: CHAIN, delegationManager: DM, salt: 2n });
  if (!derived.ok) throw new Error(derived.reason);
  const child = { ...derived.delegation, signature: `0x${'cd'.repeat(65)}` as const };
  const ns = taskNamespace();
  const ledgerEnv = { A2A_TASKS: ns, A2A_INTERNAL_MARKER: MARKER } as never;
  const performed: string[] = [];
  const specialistOutcomes: string[] = [];
  const parentRun = await runIntent(intent, {
    planner: createRuleBasedPlanner([{ match: () => true, steps }]), tools, runRef: 'home-run',
    presented: { ref: hashDelegation(parent, CHAIN, DM), wire: parent },
    ports: { mandateVerifier: delegationMandateVerifier({ uses: durableMandateUseLedger(ledgerEnv, () => ORG), principalFor: () => ORG, actor: HOME, enforcers: E, checks, now: () => NOW, presentedAll: () => [parent] }) },
    invoke: async () => {
      const member = await planMembershipOf({ steps }, 0);
      const wire = { ...child, salt: child.salt.toString(), planMember: member };
      let last: Awaited<ReturnType<typeof runIntent>> | null = null;
      for (let d = 0; d < (opts.deliveries ?? 1); d++) {
        last = await runIntent(intent, {
          planner: createRuleBasedPlanner([{ match: () => true, steps }]), tools, runRef: `specialist-run-${d}`,
          presented: { ref: hashDelegation(child, CHAIN, DM), wire: child, planMember: planMemberOfWire(wire)! },
          ports: { mandateVerifier: delegationMandateVerifier({ uses: durableMandateUseLedger(ledgerEnv, () => ORG, { handoverFrom: 'home-run' }), principalFor: () => ORG, actor: SPECIALIST, enforcers: E, checks, now: () => NOW, presentedAll: () => [child, parent] }) },
          invoke: async () => {
            if (opts.specialist === 'not-performed') throw new NotPerformed('the specialist refused before acting');
            if (opts.specialist === 'crashes-after-handover') throw new Error('the specialist died after taking the slot');
            performed.push(`specialist-${d}`); return { added: true };
          },
        });
        specialistOutcomes.push(`${last.outcome}${(last as { prompt?: { kind?: string } }).prompt?.kind ? `:${(last as { prompt?: { kind?: string } }).prompt!.kind}` : ''}`);
      }
      if (last?.outcome !== 'completed') throw (opts.specialist === 'not-performed' ? new NotPerformed('the specialist did not run the step') : new Error('the specialist did not finish'));
      return { handedOff: true };
    },
  });
  return { parentRun, performed, specialistOutcomes };
}

describe('a hand-off is ONE performance in the parent\'s slot (REVIEW M-3), through the task object\'s route', () => {
  it('NEGATIVE TWIN: the specialist performs the parent\'s step exactly once, and the parent\'s step completes', async () => {
    const { parentRun, performed, specialistOutcomes } = await scenario({ specialist: 'performs' });
    expect(performed).toEqual(['specialist-0']);
    expect(specialistOutcomes).toEqual(['completed']);
    expect(parentRun.outcome, parentRun.error).toBe('completed');
  });
  it('a hand-off delivered twice performs once: the second delivery finds the step done or held, never begins', async () => {
    const { performed, specialistOutcomes } = await scenario({ specialist: 'performs', deliveries: 3 });
    expect(performed).toEqual(['specialist-0']);
    expect(specialistOutcomes[0]).toBe('completed');
    for (const o of specialistOutcomes.slice(1)) expect(o).not.toBe('completed');
  });
  it('a specialist that performs nothing hands the slot back: the parent fails plainly, nothing performed, nothing held', async () => {
    const { parentRun, performed } = await scenario({ specialist: 'not-performed' });
    expect(performed).toEqual([]);
    expect(parentRun.outcome).toBe('failed');
  });
  it('a crash between the hand-over and the effect parks effect-uncertain ONCE, at the parent — nothing is performed twice', async () => {
    const { parentRun, performed, specialistOutcomes } = await scenario({ specialist: 'crashes-after-handover' });
    expect(performed).toEqual([]);
    expect(specialistOutcomes).toEqual(['suspended:effect-uncertain']);
    expect(parentRun.outcome).toBe('suspended');
    expect((parentRun as { prompt?: { kind?: string } }).prompt?.kind).toBe('effect-uncertain');
  });
  it('generated: 200 runs of random specialist behaviour and redeliveries — at most one performance, and a completed parent means exactly one', async () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 200; i++) {
      const behaviour = (['performs', 'not-performed', 'crashes-after-handover'] as const)[rnd(3)]!;
      const { parentRun, performed } = await scenario({ specialist: behaviour, deliveries: 1 + rnd(3) });
      expect(performed.length).toBeLessThanOrEqual(1);
      if (parentRun.outcome === 'completed') expect(performed).toHaveLength(1);
    }
  }, 60_000);
});
