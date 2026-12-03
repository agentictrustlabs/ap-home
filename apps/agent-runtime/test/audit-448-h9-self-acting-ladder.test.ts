// Spec 448 rule 6 at the pin bump: a SELF-AUTHORIZED step whose risk class carries obligations (add a passkey through the
// Ask: `high`) now climbs the approval ladder like a mandated one — the session says who acts and discharges nothing.
// Its authority party is the agent being asked (the rule the mandate's root follows), so the person signs once, as
// that party, and the act runs.
// aims-w2 H12 (spec 448 §0, N-1): her signature counts as her OWN voice only when (a) the run names its principal,
// (b) the principal's SOURCED facts say she is a Person (`principalFactsFor` → harness `chainPrincipalFacts`), (c) the
// verifier established a `step-signature` (her signature over the loop's own binding), and (d) the run reference was
// begun once (`runRefsFor`). Real: the runtime's approval port + verifier, the runtime's principal-facts reader and
// run-reference ledger, chain-state's observation cache, orchestration's loop and `judgeApprovals`. Stand-ins: the chain
// client's answers.
// NEGATIVE TWINS: no principal (M-1); a service root whose type record was rewritten to `person` (H-1); a reused run
// reference; no party for the step at all.
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec } from '@agenticprimitives/orchestration';
import { riskLadderPolicy } from '@agenticprimitives/harness';
import { createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
import { observedActReads, principalFactsOver, type AccountFacts } from './helpers/observed-chain.js';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, runRefsFor } = await import('../src/harness-run.js');

const ALICE = '0x' + 'a'.repeat(40);
const OWNER = '0x' + 'b'.repeat(40);
// Every signature verifies on this chain: what is judged is WHO may sign and in what voice.
const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }) } as never;
const env = { CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const tools: ToolSpec[] = [{ id: 'security.credential.add', description: 'add', capability: { id: 'security.credential.add', action: 'add' }, risk: 'high', selfAuthorized: true, inputSchema: { type: 'object', properties: { kind: {} } } }];
const plan = [{ id: 's0', toolId: 'security.credential.add', args: { kind: 'passkey' } }];

async function run(addressee: string | undefined, supplied: unknown[] = [], o: { principal?: string | null; facts?: Record<string, AccountFacts>; ledger?: ReturnType<typeof createMemoryMandateUseLedger>; continues?: boolean } = {}) {
  const added: string[] = [];
  const a = harnessApprovals(deps, env, [], supplied as never, ALICE as never, [], async () => false, undefined, addressee);
  const principal = o.principal === undefined ? addressee : o.principal ?? undefined;
  const r = await runIntent({ goal: 'add a passkey' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: plan }]), tools, runRef: 'r1',
    ...(principal ? { principal } : {}),
    invoke: async (_t, args) => { added.push(String(args.kind)); return { added: true }; },
    ports: {
      policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier,
      principalFacts: await principalFactsOver(o.facts ?? {}),
      runRefs: runRefsFor(env, { mandateUses: o.ledger ?? createMemoryMandateUseLedger() }, ALICE, o.continues ?? false),
    },
    ...(supplied.length ? { supplied: supplied as never } : {}),
  });
  return { r, added };
}
const signedBy = (digest: string) => [{ stepRef: 's0', signature: { digest, signer: ALICE, signature: '0x' + 'ee'.repeat(65) } }];

describe('a self-acting high-risk step is approved by its own party, in her own voice (spec 448 rule 6, §0)', () => {
  it('the person is asked to sign as the agent being asked; with her signature the parked run resumes and runs once', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await run(ALICE, [], { ledger });
    expect(first.added).toEqual([]);
    expect(first.r.outcome).toBe('suspended');
    const prompt = first.r.prompt as { kind: string; signer: string; digest: string };
    expect(prompt.kind).toBe('signature');
    expect(prompt.signer).toBe(ALICE);
    const second = await run(ALICE, signedBy(prompt.digest), { ledger, continues: true });
    expect(second.r.outcome, second.r.error).toBe('completed');
    expect(second.added).toEqual(['passkey']);
    // The receipt names HOW her voice counted, and the residual of the Person fact.
    const approved = (second.r.receipts.find((x) => x.status === 'executed') as { approvedBy?: Array<{ ownVoice?: string; personFact?: string }> } | undefined)?.approvedBy;
    expect(approved?.[0]).toMatchObject({ ownVoice: 'step-signature', personFact: 'storage-facts.v1:self-writable-type' });
  });
  it('NEGATIVE TWIN (M-1): a self-acting step with no principal named is refused — a second party cannot be told from a first', async () => {
    const first = await run(ALICE, [], { principal: null });
    const prompt = first.r.prompt as { digest: string } | undefined;
    const second = await run(ALICE, signedBy(prompt?.digest ?? '0x'), { principal: null, continues: true });
    expect(second.added).toEqual([]);
    expect(second.r.outcome).not.toBe('completed');
  });
  it('NEGATIVE TWIN (H-1): an account chartered under an owner whose type record was rewritten to `person` is not her voice', async () => {
    const facts = { [ALICE]: { type: 'person', charteredUnder: [{ owner: OWNER, status: 3 }] } };
    const first = await run(ALICE, [], { facts });
    const prompt = first.r.prompt as { digest: string };
    const second = await run(ALICE, signedBy(prompt.digest), { facts, continues: true });
    expect(second.added).toEqual([]);
    expect(second.r.error ?? '').toMatch(/chartered under an owner/);
  });
  it('NEGATIVE TWIN: a run reference already begun refuses a NEW run before anything runs', async () => {
    const ledger = createMemoryMandateUseLedger();
    await run(ALICE, [], { ledger });
    await expect(run(ALICE, [], { ledger })).rejects.toThrow(/already used/);
  });
  it('NEGATIVE TWIN: with no party for the step, her signature discharges nothing', async () => {
    const first = await run(undefined);
    const prompt = first.r.prompt as { digest: string } | undefined;
    const second = await run(undefined, signedBy(prompt?.digest ?? '0x'), { continues: true });
    expect(second.added).toEqual([]);
    expect(second.r.outcome).not.toBe('completed');
  });
});
