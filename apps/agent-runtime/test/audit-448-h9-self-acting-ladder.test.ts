// Spec 448 rule 6 at the pin bump: a SELF-AUTHORIZED step whose risk class carries obligations (add a passkey through the
// Ask: `high`) now climbs the approval ladder like a mandated one — the session says who acts and discharges nothing.
// Its authority party is the agent being asked (the rule the mandate's root follows), so the person signs once, as
// that party, and the act runs.
// NEGATIVE TWIN: with no party for such a step (neither authority nor resource declared — the port before this change),
// nobody qualifies and the act is refused for ever: "add a passkey" through the Ask could never complete.
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec } from '@agenticprimitives/orchestration';
import { riskLadderPolicy } from '@agenticprimitives/harness';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals } = await import('../src/harness-run.js');

const ALICE = '0x' + 'a'.repeat(40);
const deps = { readContract: async () => true } as never; // every signature verifies: what is judged is WHO may sign
const env = { UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const tools: ToolSpec[] = [{ id: 'security.credential.add', description: 'add', capability: { id: 'security.credential.add', action: 'add' }, risk: 'high', selfAuthorized: true, inputSchema: { type: 'object', properties: { kind: {} } } }];
const plan = [{ id: 's0', toolId: 'security.credential.add', args: { kind: 'passkey' } }];

async function run(addressee: string | undefined, supplied: unknown[] = []) {
  const added: string[] = [];
  const a = harnessApprovals(deps, env, [], supplied as never, ALICE as never, [], async () => false, undefined, addressee);
  const r = await runIntent({ goal: 'add a passkey' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: plan }]), tools, runRef: 'r1',
    invoke: async (_t, args) => { added.push(String(args.kind)); return { added: true }; },
    ports: { policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier },
    ...(supplied.length ? { supplied: supplied as never } : {}),
  });
  return { r, added };
}

describe('a self-acting high-risk step is approved by its own party (spec 448 rule 6)', () => {
  it('the person is asked to sign as the agent being asked; with her signature it runs once', async () => {
    const first = await run(ALICE);
    expect(first.added).toEqual([]);
    expect(first.r.outcome).toBe('suspended');
    const prompt = first.r.prompt as { kind: string; signer: string; digest: string };
    expect(prompt.kind).toBe('signature');
    expect(prompt.signer).toBe(ALICE);
    const second = await run(ALICE, [{ stepRef: 's0', signature: { digest: prompt.digest, signer: ALICE, signature: '0x' + 'ee'.repeat(65) } }]);
    expect(second.r.outcome, second.r.error).toBe('completed');
    expect(second.added).toEqual(['passkey']);
  });
  it('NEGATIVE TWIN: with no party for the step, her signature discharges nothing', async () => {
    const first = await run(undefined);
    const prompt = first.r.prompt as { digest: string } | undefined;
    const second = await run(undefined, [{ stepRef: 's0', signature: { digest: prompt?.digest ?? '0x', signer: ALICE, signature: '0x' + 'ee'.repeat(65) } }]);
    expect(second.added).toEqual([]);
    expect(second.r.outcome).not.toBe('completed');
  });
});
