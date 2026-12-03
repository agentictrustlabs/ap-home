// Audit 2026-12-02 H-4 (spec 448 rule 4) at the pin bump — THE TEMPORARY EXCEPTION `H-4/handoff-pin` IS GONE. A step the
// playbook hands to a specialist is no longer signed intent-only: the parent is plan-bound like every other step, and the
// hand-off travels in the MEMBER FORM — the child binds the parent's plan digest, and the presented child wire carries
// `planMember` (`planMembershipOf(parentPlan, index)`), which the specialist's verifier recomputes.
// NEGATIVE TWIN: on the commit before this one, the declared hand-off step's requirement had no plan digest
// (`handoffException: { id: 'H-4/handoff-pin' }`), and the child bound the specialist's own one-step plan.
import { describe, it, expect, vi } from 'vitest';
import { runIntent, createRuleBasedPlanner, planDigest, planMembershipOf, type ToolSpec, type PlanStep } from '@agenticprimitives/orchestration';
import { createMemoryMandateUseLedger, deriveMandate, intentDigest, buildDigestBindingCaveat, capabilityHandler, registerDefaultSubsetHandlers, hashDelegation, ROOT_AUTHORITY,
  CAPABILITY_RAR_TYPE, type Delegation, type EnforcerAddresses, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { delegationMandateVerifier } from '@agenticprimitives/harness';
import { observedActReads, observedChecksFrom, observedWireChecksFrom, observedFromReadContract } from './helpers/observed-chain.js';

const SPECIALISTS = [{ capability: 'poker.advise', executor: 'coach.svc' }];
vi.mock('../src/playbook-aliases.js', async (orig) => ({ ...(await orig<object>()), loadPlaybook: async () => ({ specialists: SPECIALISTS }) }));
const { askReplyFor, handoffChildRequirement, planMemberOfWire } = await import('../src/harness-run.js');
registerDefaultSubsetHandlers();

const env = {
  CHAIN_ID: '34348', DELEGATION_MANAGER: '0x710cb1bF08C234Df397e0910331e0A29710EF4F7', TIMESTAMP_ENFORCER: '0xBb8fF9c82417189c6EfeBbB369e9dd9d651aa0f3',
  VALUE_ENFORCER: '0x8759c1a6cEBF1D5069e9434EF46327Bf2ef69975', ALLOWED_TARGETS_ENFORCER: '0xb06252FaD1D41B9943c73ec696Af70F268581625',
  ALLOWED_METHODS_ENFORCER: '0xa076b759D6785bA5E67016e399Af651fC2ABC811', DIGEST_BINDING_ENFORCER: '0xA3bb9BCC9b2F6F2419E1aBe5ED6Fd5399b9E68e1',
  HARNESS_AGENT_SA: '0xd34c3fbc89706dd57d426546dcebd3ba926ede35',
} as never;
const ORG = '0x3d653cbab0c99b1513439758eb2eac2039caa6e1' as const;

describe('the declared hand-off step is plan-bound — no exception (audit H-4, pin bump)', () => {
  it('NEGATIVE TWIN: the requirement for a step the playbook hands to a specialist binds the plan, and names no exception', async () => {
    const intent = { goal: 'advise me' };
    const required = { stepRef: 's0', toolId: 'poker.advise', capability: { id: 'poker.advise', action: 'advise', resource: ORG }, risk: 'medium', args: {} };
    const r = await askReplyFor(env, {
      intent, addressee: ORG, deps: { readSubjectRecord: async () => null } as never,
      result: { runRef: 'r1', plan: { steps: [{ id: 's0', toolId: 'poker.advise', args: {}, executor: 'coach.svc' }] }, steps: [], receipts: [], outcome: 'authority-required', required } as never,
    });
    expect(r.kind).toBe('authority_required');
    const req = r as unknown as { requirement: { planDigest?: string; intentDigest: string }; handoffException?: unknown };
    expect(req.requirement.planDigest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(req.requirement.intentDigest).toBe(intentDigest(intent));
    expect(req.handoffException).toBeUndefined();
  });
});

// The member form, judged by the REAL harness verifier, with the runtime's own child requirement and wire reader.
const SPECIALIST = '0x0a60000000000000000000000000000000000009' as const;
const HOME = '0x0a60000000000000000000000000000000000002' as const;
const NOW = 1_800_000_000; const CHAIN = 34348; const DM = '0x0000000000000000000000000000000000000010' as const;
const E: EnforcerAddresses = {
  delegationManager: DM, timestamp: '0x0000000000000000000000000000000000000011', value: '0x0000000000000000000000000000000000000012',
  allowedTargets: '0x0000000000000000000000000000000000000022', allowedMethods: '0x0000000000000000000000000000000000000033',
  payment: '0x0000000000000000000000000000000000000044', digestBinding: '0x00000000000000000000000000000000000000d1',
};
const checks = observedChecksFrom<Delegation>({ isRevoked: () => false, verifySignature: () => true, delegationDigest: (d: Delegation) => hashDelegation(d, CHAIN, DM) }, { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM });
const tools: ToolSpec[] = [{ id: 'org.addMember', description: 'add', capability: { id: 'organization.membership.add', action: 'add', resourceArg: 'org' }, risk: 'medium', inputSchema: { type: 'object', properties: { org: {}, member: {} } } }];
const addTwo = { goal: 'add sarah and bob to the org', context: { org: ORG } };
const parentPlan: PlanStep[] = [{ id: 's0', toolId: 'org.addMember', args: { org: ORG, member: 'sarah' } }, { id: 's1', toolId: 'org.addMember', args: { org: ORG, member: 'bob' } }];
const req: MandateRequirementV1 = { type: CAPABILITY_RAR_TYPE, actions: ['organization.membership.add'], locations: [ORG], intentDigest: intentDigest(addTwo), validAfter: NOW - 60, validUntil: NOW + 3600 };

async function handOff() {
  const pd = await planDigest({ steps: parentPlan }) as `0x${string}`;
  const parentReq = { ...req, planDigest: pd };
  const parent: Delegation = { delegator: ORG, delegate: HOME, authority: ROOT_AUTHORITY, salt: 1n, signature: `0x${'ab'.repeat(65)}`,
    caveats: [...capabilityHandler.toCaveats(req, E), buildDigestBindingCaveat(E.digestBinding, 'intent', req.intentDigest), buildDigestBindingCaveat(E.digestBinding, 'plan', pd)] };
  const childReq = handoffChildRequirement(parentReq, NOW);
  const derived = deriveMandate({ parent, parentRequirement: parentReq, requirement: childReq, grantee: SPECIALIST, enforcers: E, chainId: CHAIN, delegationManager: DM, salt: 2n });
  if (!derived.ok) throw new Error(derived.reason);
  const child = { ...derived.delegation, signature: `0x${'cd'.repeat(65)}` as const };
  return { parent, child, childReq, pd, childRef: hashDelegation(child, CHAIN, DM) };
}
const run = async (h: Awaited<ReturnType<typeof handOff>>, wire: unknown, runRef: string) => {
  const calls: string[] = [];
  const uses = createMemoryMandateUseLedger();
  const verifier = delegationMandateVerifier({ uses, principalFor: () => ORG, actor: SPECIALIST, enforcers: E, checks, now: () => NOW, presentedAll: () => [h.child, h.parent] });
  const planMember = planMemberOfWire(wire);
  const r = await runIntent(addTwo, { planner: createRuleBasedPlanner([{ match: () => true, steps: [parentPlan[0]!] }]), tools, runRef, invoke: async (_t, a) => { calls.push(String(a.member)); return {}; }, ports: { mandateVerifier: verifier }, presented: { ref: h.childRef, wire: h.child, ...(planMember ? { planMember } : {}) } });
  return { r, calls };
};

describe('the hand-off in the member form (audit H-4, spec 448 rule 4)', () => {
  it('the child binds the PARENT plan digest and narrows only the window', async () => {
    const h = await handOff();
    expect(h.childReq.planDigest).toBe(h.pd);
    expect(h.childReq.validUntil).toBe(NOW + 600);
    expect(h.childReq.intentDigest).toBe(req.intentDigest);
  });
  it('the specialist runs the handed step under the member form carried on the wire — once; without it, it is refused', async () => {
    const h = await handOff();
    const member = await planMembershipOf({ steps: parentPlan }, 0);
    const withMember = await run(h, { ...h.child, salt: h.child.salt.toString(), planMember: member }, 'spec-1');
    expect(withMember.r.outcome, withMember.r.error).toBe('completed');
    expect(withMember.calls).toEqual(['sarah']);
    const bare = await run(h, { ...h.child, salt: h.child.salt.toString() }, 'spec-2');
    expect(bare.r.outcome).toBe('denied');
    expect(bare.calls).toEqual([]);
  });
  it('a malformed member form is not read as one', () => {
    expect(planMemberOfWire({ planMember: { planDigest: '0x1', steps: 'x', index: 0 } })).toBeUndefined();
    expect(planMemberOfWire({ planMember: { planDigest: '0x1', steps: [], index: 0.5 } })).toBeUndefined();
    expect(planMemberOfWire({})).toBeUndefined();
  });
});
