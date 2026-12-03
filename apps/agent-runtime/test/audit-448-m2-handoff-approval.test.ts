// REVIEW M-2: a high-risk step handed to a specialist from a MULTI-STEP plan. Her approval was signed over the parent plan's
// digest and the step as it stands there; the specialist judged it over its own one-step plan, so it never matched and the
// run waited for ever. The specialist now judges the approval by the member form the verifier proved (`evidence.member`):
// THIS step of THAT approved plan. NEGATIVE TWIN: the reviewer's two-step case (pay, then message) was `pending`.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { planDigest, planMembershipOf, judgeApprovals } from '@agenticprimitives/orchestration';
import { observedActReads } from './helpers/observed-chain.js';

// These cases exercise the OLDER approval digest, accepted only inside its dated window (F1,
// LEGACY_APPROVAL_DIGEST_ACCEPTED_UNTIL_MS): the clock is held inside it, so they keep testing what they test after that date.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-05T12:00:00Z')); });
afterAll(() => { vi.useRealTimers(); });
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, approvalDigestFor } = await import('../src/harness-run.js');

const ORG = '0x' + 'c'.repeat(40);
const STEWARD = '0x' + 'a'.repeat(40);
const CHILD = '0x' + '2'.repeat(64);
const PARENT = '0x' + '3'.repeat(64);
const INTENT = '0x' + '1'.repeat(64);
// aims-w2 H2/H12 — approval signatures are act reads through the REAL observation cache; this chain verifies every one.
const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }) } as never;
const env = { CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const holdsRole = async (role: string, a: string, p: string) => role === 'steward' && p === ORG && a === STEWARD;
const parentSteps = [
  { id: 's0', toolId: 'org.pay', args: { org: ORG, to: 'bob', amount: '5' } },
  { id: 's1', toolId: 'org.message', args: { org: ORG, to: 'bob', text: 'paid' } },
];
const capability = { id: 'org.pay', action: 'execute', authority: ORG };
const obligations = [{ kind: 'second-party-approval', dischargeableBy: { role: 'steward' }, imposedBy: 'tool-policy:MINIMUM_AUTHORITY:high' }];

async function atSpecialist(approvalFor: { stepRef: string; planDigest: string }, memberIndex = 0) {
  const parentPlan = await planDigest({ steps: parentSteps } as never);
  const member = await planMembershipOf({ steps: parentSteps } as never, memberIndex);
  const childPlan = await planDigest({ steps: [parentSteps[memberIndex]!] } as never);
  const digest = approvalDigestFor({ stepRef: approvalFor.stepRef, mandateRef: PARENT, intentDigest: INTENT, capability: capability.id, action: capability.action, planDigest: approvalFor.planDigest });
  const keyring = [{ ref: CHILD, wire: { delegator: STEWARD, authority: PARENT, caveats: [] }, planMember: member }, { ref: PARENT, wire: { delegator: ORG, caveats: [{ enforcer: '0x' + '8'.repeat(40), terms: '0x' }] } }] as never;
  const approvals = harnessApprovals(deps, env, [], [{ stepRef: parentSteps[memberIndex]!.id, signature: { digest, signer: STEWARD, signature: '0x' + 'ee'.repeat(65) } }] as never, undefined, keyring, holdsRole);
  const port = approvals.port;
  const verifier = { ...approvals.verifier }; // the approval verifier the loop judges records with (a copy of the object, not a signature-check port)
  const step = { runRef: 'spec-run', stepRef: parentSteps[memberIndex]!.id, tool: { id: 'org.pay' }, capability, args: parentSteps[memberIndex]!.args };
  const evidence = { intentDigest: INTENT, mandateRef: CHILD, chain: { accountabilityRoot: ORG, actingAgent: '0x' + 'd'.repeat(40) }, member: { planDigest: member.planDigest, index: memberIndex, operation: parentSteps[memberIndex]!.id, stepRef: parentSteps[memberIndex]!.id, countedUnder: PARENT } };
  const out = await port.request({ runRef: 'spec-run', stepRef: step.stepRef, planDigest: childPlan, evidence, step, obligations } as never) as { status: string; records?: unknown[] };
  const judged = out.status === 'discharged' ? await judgeApprovals({ obligations: obligations as never, records: out.records, step: step as never, planDigest: childPlan, evidence: evidence as never, verifier }) : null;
  return { out, judged, parentPlan, childPlan };
}

describe('a handed-over step\'s approval is judged against the approved parent plan (REVIEW M-2)', () => {
  it('NEGATIVE TWIN: two-step plan, her approval of step s0 of the PARENT plan discharges it at the specialist', async () => {
    const parentPlan = await planDigest({ steps: parentSteps } as never);
    const { out, judged } = await atSpecialist({ stepRef: 's0', planDigest: parentPlan });
    expect(out.status).toBe('discharged');
    expect(judged?.ok, JSON.stringify(judged)).toBe(true);
  });
  it('an approval of ANOTHER step of that plan, or one over the specialist\'s own one-step plan, discharges nothing', async () => {
    const parentPlan = await planDigest({ steps: parentSteps } as never);
    expect((await atSpecialist({ stepRef: 's1', planDigest: parentPlan })).out.status).not.toBe('discharged');
    const childPlan = await planDigest({ steps: [parentSteps[0]!] } as never);
    expect((await atSpecialist({ stepRef: 's0', planDigest: childPlan })).out.status).not.toBe('discharged');
  });
});
