// aims-w2 H12 × owner rule 2026-12-02: "live sites are dev estates; no security fix may cost a demo persona a flow there".
// The own-voice rule (spec 448 §0) counts a person's own approval only from an account whose custody holds a passkey; a
// demo persona's custodian is an EOA key, so her own high-risk acts (add a passkey, send mail as her) would be refused for
// ever on a development estate. The estate's DEMO STEWARD — a distinct demo persona holding a stewardship grant from her
// that verifies on chain — is ASKED instead, and its signature is judged like any steward's. The own-voice rule is not
// touched: her own signature still never counts without a passkey.
// Real: the runtime's approval port + verifier, the principal-facts reader, the run-reference ledger, orchestration's
// loop and `judgeApprovals`, chain-state's observation cache. Stand-ins: the chain client; `holdsRole` (the stewardship
// read is `stewardshipOver`, tested on its own).
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec } from '@agenticprimitives/orchestration';
import { riskLadderPolicy } from '@agenticprimitives/harness';
import { createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
import { observedActReads, principalFactsOver, type AccountFacts } from './helpers/observed-chain.js';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, runRefsFor } = await import('../src/harness-run.js');

const MAYA = '0x' + 'a'.repeat(40);      // a demo persona: EOA custodian, no passkey
const STEWARD = '0x' + '5'.repeat(40);   // the estate's demo steward
const baseEnv = { ESTATE_STAGE: 'development', CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) };
const tools: ToolSpec[] = [{ id: 'security.credential.add', description: 'add', capability: { id: 'security.credential.add', action: 'add' }, risk: 'high', selfAuthorized: true, inputSchema: { type: 'object', properties: { kind: {} } } }];
const plan = [{ id: 's0', toolId: 'security.credential.add', args: { kind: 'passkey' } }];

async function turn(o: { steward?: string; stage?: string | null; stewardHoldsRole?: boolean; facts?: Record<string, AccountFacts>; approvals?: unknown[]; ledger: ReturnType<typeof createMemoryMandateUseLedger>; continues: boolean }) {
  const { ESTATE_STAGE: _dev, ...rest } = baseEnv;
  const env = { ...rest, ...(o.stage === null ? {} : { ESTATE_STAGE: o.stage ?? 'development' }), ...(o.steward ? { DEMO_APPROVAL_STEWARD: o.steward } : {}) } as never;
  const principalFacts = await principalFactsOver(o.facts ?? { [MAYA]: { passkeys: 0, name: 'maya.me' } });
  const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }), principalFacts } as never;
  const holdsRole = async (role: string, approver: string, party: string) => role === 'steward' && party === MAYA && approver === STEWARD && o.stewardHoldsRole !== false;
  const a = harnessApprovals(deps, env, (o.approvals ?? []) as never, [], MAYA as never, [], holdsRole, undefined, MAYA);
  const added: string[] = [];
  const r = await runIntent({ goal: 'add a passkey' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: plan }]), tools, runRef: 'r1', principal: MAYA,
    invoke: async (_t, args) => { added.push(String(args.kind)); return { added: true }; },
    ports: { policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier, principalFacts, runRefs: runRefsFor(env, { mandateUses: o.ledger }, MAYA, o.continues) },
  });
  return { r, added, prompt: r.prompt as { signer: string; digest: string; prompt: string } | undefined };
}
const sig = '0x' + 'ee'.repeat(65);

describe('the demo steward is ASKED when a passkey-less demo persona\'s own voice cannot count (dev estates)', () => {
  it('BEFORE (no steward declared): her own signature is refused for want of a passkey — the flow is lost', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await turn({ ledger, continues: false });
    expect(first.prompt?.signer).toBe(MAYA);
    const second = await turn({ ledger, continues: true, approvals: [{ approver: MAYA, digest: first.prompt!.digest, signature: sig }] });
    expect(second.added).toEqual([]);
    expect(second.r.error ?? '').toMatch(/passkey/);
  });
  it('AFTER (steward declared, stewardship on chain): the steward is asked, signs, and the act runs once — not as her own voice', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await turn({ ledger, continues: false, steward: STEWARD });
    expect(first.r.outcome).toBe('suspended');
    expect(first.prompt?.signer).toBe(STEWARD);
    expect(first.prompt?.prompt).toMatch(/demo steward/);
    const second = await turn({ ledger, continues: true, steward: STEWARD, approvals: [{ approver: STEWARD, digest: first.prompt!.digest, signature: sig }] });
    expect(second.r.outcome, second.r.error).toBe('completed');
    expect(second.added).toEqual(['passkey']);
    const by = (second.r.receipts.find((x) => x.status === 'executed') as { approvedBy?: Array<{ approver: string; ownVoice?: string }> }).approvedBy;
    expect(by?.[0]?.approver).toBe(STEWARD);
    expect(by?.[0]?.ownVoice).toBeUndefined();
  });
  it('NEGATIVE TWIN: a declared steward that holds no stewardship over her on chain is not asked, and ITS OWN signature over ITS OWN binding counts for nothing', async () => {
    // F6 — the steward's signature is over the digest the loop binds for THE STEWARD as approver (the digest it would be
    // asked to sign), so only the stewardship check can refuse it: removing that check turns this red.
    const stewardDigest = (await turn({ ledger: createMemoryMandateUseLedger(), continues: false, steward: STEWARD })).prompt!.digest;
    const ledger = createMemoryMandateUseLedger();
    const first = await turn({ ledger, continues: false, steward: STEWARD, stewardHoldsRole: false });
    expect(first.prompt?.signer).toBe(MAYA);
    expect(stewardDigest).not.toBe(first.prompt!.digest); // a different binding (approver = steward), not her digest
    const forced = await turn({ ledger, continues: true, steward: STEWARD, stewardHoldsRole: false, approvals: [{ approver: STEWARD, digest: stewardDigest, signature: sig }] });
    expect(forced.added).toEqual([]);
    expect(forced.r.outcome).not.toBe('completed');
  });
  it('F5 — the runtime ignores a declared steward unless ITS OWN estate stage is development (production, or none declared)', async () => {
    for (const stage of ['production', null, 'Development']) {
      const ledger = createMemoryMandateUseLedger();
      const first = await turn({ ledger, continues: false, steward: STEWARD, stage });
      // Who is ASKED changes, nothing else: she is asked (the general steward rule is the same on every estate).
      expect(first.prompt?.signer, String(stage)).toBe(MAYA);
      expect(first.prompt?.prompt ?? '', String(stage)).not.toMatch(/demo steward/);
    }
  });
  it('NEGATIVE TWIN: a person whose custody holds a passkey is asked herself — the steward is never put in her place', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await turn({ ledger, continues: false, steward: STEWARD, facts: { [MAYA]: { passkeys: 1, custodians: 2, name: 'maya.me' } } });
    expect(first.prompt?.signer).toBe(MAYA);
    const second = await turn({ ledger, continues: true, steward: STEWARD, facts: { [MAYA]: { passkeys: 1, custodians: 2, name: 'maya.me' } }, approvals: [{ approver: MAYA, digest: first.prompt!.digest, signature: sig }] });
    expect(second.r.outcome, second.r.error).toBe('completed');
  });
});
