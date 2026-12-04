// The live-gate scripts mint root mandates with ONE builder — the Home's `mandateCaveats` — through
// `scripts/lib/mandate-caveats.mts` (spec 448 rule 4, audit H-4). Judged by the REAL harness verifier:
//   - a mandate built by the helper binds intent AND plan and the step runs, once;
//   - NEGATIVE TWIN: the retired intent-only shape (48 gate scripts minted it) is refused `plan-unbound`;
//   - the helper itself refuses a requirement that names no plan digest (as the Home's assertPlanBound does).
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, planDigest, type ToolSpec, type PlanStep } from '@agenticprimitives/orchestration';
import { createMemoryMandateUseLedger, intentDigest, registerDefaultSubsetHandlers, hashDelegation, ROOT_AUTHORITY, CAPABILITY_RAR_TYPE,
  type Delegation, type EnforcerAddresses, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { delegationMandateVerifier } from '@agenticprimitives/harness';
import { observedChecksFrom } from './helpers/observed-chain.js';
import { gateMandateCaveats, intentOnlyCaveatsForTwin } from '../../../scripts/lib/mandate-caveats.mjs';
import { mandateCaveats } from '../../home/src/home/mandate-caveats';

registerDefaultSubsetHandlers();
const ORG = '0x3d653cbab0c99b1513439758eb2eac2039caa6e1' as const;
const HOME = '0x0a60000000000000000000000000000000000002' as const;
const NOW = 1_800_000_000; const CHAIN = 34348; const DM = '0x0000000000000000000000000000000000000010' as const;
const E: EnforcerAddresses = {
  delegationManager: DM, timestamp: '0x0000000000000000000000000000000000000011', value: '0x0000000000000000000000000000000000000012',
  allowedTargets: '0x0000000000000000000000000000000000000022', allowedMethods: '0x0000000000000000000000000000000000000033',
  payment: '0x0000000000000000000000000000000000000044', digestBinding: '0x00000000000000000000000000000000000000d1',
};
const checks = observedChecksFrom<Delegation>({ isRevoked: () => false, verifySignature: () => true, delegationDigest: (d: Delegation) => hashDelegation(d, CHAIN, DM) }, { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM });
const tools: ToolSpec[] = [{ id: 'org.addMember', description: 'add', capability: { id: 'organization.membership.add', action: 'add', resourceArg: 'org' }, risk: 'medium', inputSchema: { type: 'object', properties: { org: {}, member: {} } } }];
const intent = { goal: 'add sarah to the org', context: { org: ORG } };
const steps: PlanStep[] = [{ id: 's0', toolId: 'org.addMember', args: { org: ORG, member: 'sarah' } }];
const baseReq: MandateRequirementV1 = { type: CAPABILITY_RAR_TYPE, actions: ['organization.membership.add'], locations: [ORG], intentDigest: intentDigest(intent), validAfter: NOW - 60, validUntil: NOW + 3600 };

const mint = (caveats: Delegation['caveats']): Delegation => ({ delegator: ORG, delegate: HOME, authority: ROOT_AUTHORITY, caveats, salt: 1n, signature: `0x${'ab'.repeat(65)}` });
async function run(wire: Delegation, runRef: string) {
  const calls: string[] = [];
  const verifier = delegationMandateVerifier({ uses: createMemoryMandateUseLedger(), principalFor: () => ORG, actor: HOME, enforcers: E, checks, now: () => NOW, presentedAll: () => [wire] });
  const r = await runIntent(intent, { planner: createRuleBasedPlanner([{ match: () => true, steps }]), tools, runRef, invoke: async (_t, a) => { calls.push(String(a.member)); return {}; }, ports: { mandateVerifier: verifier }, presented: { ref: hashDelegation(wire, CHAIN, DM), wire } });
  return { r, calls };
}

describe('gate scripts mint the Home\'s mandate (scripts/lib/mandate-caveats.mts)', () => {
  it('the helper IS the Home builder: same caveats, byte for byte', async () => {
    const req = { ...baseReq, planDigest: (await planDigest({ steps })) as `0x${string}` };
    expect(gateMandateCaveats(req, E)).toEqual(mandateCaveats(req, E as never));
  });
  it('a helper-minted mandate binds the plan and the step runs once', async () => {
    const req = { ...baseReq, planDigest: (await planDigest({ steps })) as `0x${string}` };
    const { r, calls } = await run(mint(gateMandateCaveats(req, E)), 'gate-1');
    expect(r.outcome, r.error).toBe('completed');
    expect(calls).toEqual(['sarah']);
  });
  it('NEGATIVE TWIN: the retired intent-only shape is refused plan-unbound and nothing runs', async () => {
    const { r, calls } = await run(mint(intentOnlyCaveatsForTwin(baseReq, E)), 'gate-2');
    expect(r.outcome).toBe('denied');
    expect(String(r.error)).toMatch(/plan-unbound/);
    expect(calls).toEqual([]);
  });
  it('the helper refuses a requirement that names no plan digest (nothing is signed for "this sentence, any plan")', () => {
    expect(() => gateMandateCaveats(baseReq, E)).toThrow(/not bound to a checked plan/);
  });
});
