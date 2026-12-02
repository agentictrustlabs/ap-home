// Audit 2026-12-02 H-4 — the ONE named exception to "every mandate is bound to the checked plan" (spec 448 rule 4;
// HOME-integration review item 7), `H4_HANDOFF_PIN`: a step the agent's PLAYBOOK hands to a specialist gets an intent-only
// requirement, because the pinned delegation verifier judges the parent's plan caveat against the specialist's one-step
// plan and refuses it. These hold the exception to exactly that step: if it widens to any other step, they fail.
import { describe, it, expect, vi } from 'vitest';
import { intentDigest } from '@agenticprimitives/delegation';

const SPECIALISTS = [{ capability: 'treasury.payment.execute', executor: 'runtime-c3s0.svc' }, { capability: 'poker.advise', executor: 'coach.svc' }];
vi.mock('../src/playbook-aliases.js', async (orig) => ({ ...(await orig<object>()), loadPlaybook: async () => ({ specialists: SPECIALISTS }) }));
const { askReplyFor, declaredHandoffException, withHandoffException, H4_HANDOFF_PIN } = await import('../src/harness-run.js');

const env = {
  CHAIN_ID: '34348', DELEGATION_MANAGER: '0x710cb1bF08C234Df397e0910331e0A29710EF4F7', TIMESTAMP_ENFORCER: '0xBb8fF9c82417189c6EfeBbB369e9dd9d651aa0f3',
  VALUE_ENFORCER: '0x8759c1a6cEBF1D5069e9434EF46327Bf2ef69975', ALLOWED_TARGETS_ENFORCER: '0xb06252FaD1D41B9943c73ec696Af70F268581625',
  ALLOWED_METHODS_ENFORCER: '0xa076b759D6785bA5E67016e399Af651fC2ABC811', DIGEST_BINDING_ENFORCER: '0xA3bb9BCC9b2F6F2419E1aBe5ED6Fd5399b9E68e1',
  HARNESS_AGENT_SA: '0xd34c3fbc89706dd57d426546dcebd3ba926ede35',
} as never;
const ORG = '0x3d653cbab0c99b1513439758eb2eac2039caa6e1' as const;
const intent = { goal: 'tell the team hello' };
const required = { stepRef: 's0', toolId: 'organization.note', capability: { id: 'organization.note', action: 'write', resource: ORG }, risk: 'medium', args: {} };
const reply = (step: Record<string, unknown>, capabilityId = 'organization.note') => askReplyFor(env, {
  intent, addressee: ORG, deps: { readSubjectRecord: async () => null } as never,
  result: { runRef: 'r1', plan: { steps: [{ id: 's0', toolId: 'organization.note', args: {}, ...step }] }, steps: [], receipts: [], outcome: 'authority-required', required: { ...required, capability: { ...required.capability, id: capabilityId } } } as never,
});
const reqOf = (r: Awaited<ReturnType<typeof askReplyFor>>) => (r.kind === 'authority_required' ? r : null);

describe('the hand-off exception is exactly the playbook\'s declared hand-off (audit H-4, `H4_HANDOFF_PIN`)', () => {
  it('declared: the playbook names this executor for this capability — and nothing else qualifies', () => {
    expect(declaredHandoffException({ toolId: 'x', executor: 'Runtime-C3S0.svc' }, 'treasury.payment.execute', SPECIALISTS)).toEqual({ id: H4_HANDOFF_PIN, executor: 'runtime-c3s0.svc' });
    expect(declaredHandoffException({ toolId: 'x' }, 'treasury.payment.execute', SPECIALISTS)).toBeNull();
    expect(declaredHandoffException({ toolId: 'x', executor: 'someone-else.svc' }, 'treasury.payment.execute', SPECIALISTS)).toBeNull();
    expect(declaredHandoffException({ toolId: 'x', executor: 'runtime-c3s0.svc' }, 'organization.note', SPECIALISTS)).toBeNull();
    expect(declaredHandoffException({ toolId: 'x', executor: 'runtime-c3s0.svc' }, 'treasury.payment.execute', [])).toBeNull();
  });
  it('the declared hand-off step\'s requirement is intent-only and says why; every other step is plan-bound', async () => {
    const handoff = reqOf(await reply({ executor: 'coach.svc' }, 'poker.advise'));
    expect(handoff?.handoffException).toEqual({ id: H4_HANDOFF_PIN, executor: 'coach.svc' });
    expect(handoff?.requirement.planDigest).toBeUndefined();
    expect(handoff?.requirement.intentDigest).toBe(intentDigest(intent));
    for (const [step, cap] of [[{}, 'poker.advise'], [{ executor: 'someone-else.svc' }, 'poker.advise'], [{ executor: 'coach.svc' }, 'organization.note'], [{ executor: 'runtime-c3s0.svc' }, 'poker.advise']] as const) {
      const r = reqOf(await reply(step, cap));
      expect(r?.handoffException, JSON.stringify([step, cap])).toBeUndefined();
      expect(r?.requirement.planDigest, JSON.stringify([step, cap])).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });
  it('the hand-off\'s receipt observation records that the exception was taken', () => {
    const r = withHandoffException({ paid: true }) as { observation: { evidence: Array<{ ref: string }> } };
    expect(r.observation.evidence.some((e) => e.ref.includes(H4_HANDOFF_PIN))).toBe(true);
  });
});

describe('under the exception the specialist\'s child is still plan-bound (audit H-4, `H4_HANDOFF_PIN`)', () => {
  it('a child bound to the specialist\'s one-step plan derives from the intent-only parent', async () => {
    const { deriveMandate, CAPABILITY_RAR_TYPE } = await import('@agenticprimitives/delegation');
    const { handoffChildRequirement } = await import('../src/harness-run.js');
    const e = env as unknown as Record<string, string>;
    const enforcers = { delegationManager: e.DELEGATION_MANAGER, timestamp: e.TIMESTAMP_ENFORCER, allowedTargets: e.ALLOWED_TARGETS_ENFORCER, allowedMethods: e.ALLOWED_METHODS_ENFORCER, value: e.VALUE_ENFORCER, payment: e.VALUE_ENFORCER, digestBinding: e.DIGEST_BINDING_ENFORCER };
    const now = Math.floor(Date.now() / 1000);
    const parentReq = { type: CAPABILITY_RAR_TYPE, actions: ['poker.advise'], intentDigest: intentDigest(intent), validAfter: now - 60, validUntil: now + 3600 };
    const childReq = await handoffChildRequirement(parentReq as never, { steps: [{ toolId: 'poker.advise', args: {}, id: 's0' }] } as never, now);
    expect(childReq.planDigest).toMatch(/^0x[0-9a-f]{64}$/);
    const parent = { delegator: ORG, delegate: e.HARNESS_AGENT_SA, authority: `0x${'ff'.repeat(32)}`, caveats: [], salt: 1n, signature: '0x' };
    const derived = deriveMandate({ parent: parent as never, parentRequirement: parentReq as never, requirement: childReq as never, grantee: e.HARNESS_AGENT_SA as never, enforcers: enforcers as never, chainId: 34348, delegationManager: e.DELEGATION_MANAGER as never, salt: 2n });
    expect(derived.ok, derived.ok ? '' : String((derived as { reason?: string }).reason)).toBe(true);
  });
});
