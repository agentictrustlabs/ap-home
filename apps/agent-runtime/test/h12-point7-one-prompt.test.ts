// aims-w2 H12 POINT 7 — A HIGH-RISK ACT ON HER OWN AUTHORITY ASKS ONCE.
//
// Before: the run parked `authority_required`; her Home approved the mandate in one operation; the resume parked AGAIN for
// her approval of the step (a second signature prompt). Now the runtime OFFERS what that approval binds
// (`stepApproval`), her Home computes its digest under the mandate digest IT computed (harness `approvalsToSignWithMandate`
// restated, byte-equal) and approves both in the same operation; the resume carries the approval as an answer into that
// step, and the run completes.
//
// REAL, end to end: orchestration's loop (`runIntent`) both legs; the runtime's reply builder (`askReplyFor`), its approval
// port + verifier (`harnessApprovals`), its principal-facts reader and run-reference ledger, the risk-ladder policy with the
// runtime's discharge map; the harness's mandate verifier over faithnet's DEPLOYED enforcers; the Home's
// `mintApprovedMandate` (it builds the mandate, the batch it checks, the digests it approves). STAND-INS: the chain client
// (an account answers ERC-1271 `0x03` for a hash its operation approved), and the runtime's `/harness/authorize`
// (it returns the operation an oracle builds from agent-account's helpers, and records what was approved when signed).
// NEGATIVE TWINS: an approval bound to another mandate; one for another step; a resume carrying no approval; no offer for
// an account whose own voice would not count.
import { describe, it, expect, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { hashDelegation, createMemoryMandateUseLedger, type Delegation } from '@agenticprimitives/delegation';
import { delegationMandateVerifier, riskLadderPolicy } from '@agenticprimitives/harness';
import { runIntent, createRuleBasedPlanner, type ToolSpec } from '@agenticprimitives/orchestration';
import { buildApproveHashCall, buildExecuteBatchCallData } from '@agenticprimitives/agent-account';
import { getUserOperationHash } from 'viem/account-abstraction';
import { estateAuthority, observedDelegationChecks } from '@ap-home/shared/authority-observations';
import { wranglerVars } from '../../../scripts/estate-shape.mts';
import { stubChainClient, principalFactsOver } from './helpers/observed-chain.js';

vi.mock('../../home/src/csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}) }));
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { askReplyFor, harnessApprovals, runRefsFor, harnessEnforcers, STEP_APPROVAL_DISCHARGE } = await import('../src/harness-run.js');
const { mintApprovedMandate } = await import('../../home/src/home/ask');
const { stepApprovalDigests } = await import('../../home/src/lib/step-approval');
const { CHAIN_ID, CONTRACTS, CONTRACTS_GENERATION } = await import('../../home/src/lib/chain');

const env = wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'faithnet') as Record<string, string>;
const PERSON = '0x00000000000000000000000000000000000a11ce' as Address;
const HARNESS = env.HARNESS_AGENT_SA!.toLowerCase() as Address;
const DM = env.DELEGATION_MANAGER as Address;
const TOOL = 'account.recovery.seal';
const tools: ToolSpec[] = [{ id: TOOL, description: 'a high-risk act on her own account', capability: { id: TOOL, action: 'write' }, risk: 'high', inputSchema: { type: 'object', properties: { label: {} } } }];
const plan = [{ id: 's0', toolId: TOOL, args: { label: 'the kitchen drawer key' } }];
const intent = { goal: 'seal my recovery kit' };

/** Her chain: the account answers ERC-1271 for a hash ITS operation approved (`0x03`), nothing else. */
function chain() {
  const approved = new Set<string>();
  const client = stubChainClient({ isValidSig: (signer, digest, sig) => sig === '0x03' && approved.has(`${signer.toLowerCase()}|${digest.toLowerCase()}`) });
  const authority = estateAuthority(env as never, { client })!;
  return { approved, authority };
}

/** The runtime's /harness/authorize: builds the operation for the digests asked (an independent oracle), and when the
 *  operation comes back signed, the chain records each digest as approved by the sender. */
function authorizeEndpoint(approved: Set<string>, sender: Address, extraApproved: Hex[] = []) {
  let lastDigests: Hex[] = [];
  let prompts = 0;
  const batchFor = (digests: Hex[]) => {
    const calls = digests.map((d) => buildApproveHashCall(CONTRACTS.approvedHashRegistry as Address, d, { generation: CONTRACTS_GENERATION, account: sender } as never));
    const callData = buildExecuteBatchCallData(calls as never);
    const PM = '0x0000000000000000000000000000000000000b0b';
    const op = { sender, nonce: 7n, callData, callGasLimit: 300000n, verificationGasLimit: 500000n, preVerificationGas: 60000n, maxPriorityFeePerGas: 1n, maxFeePerGas: 3n, paymaster: PM, paymasterVerificationGasLimit: 50000n, paymasterPostOpGasLimit: 0n, paymasterData: '0x' as const, signature: '0x' as const };
    const userOpHash = getUserOperationHash({ userOperation: op as never, entryPointAddress: CONTRACTS.entryPoint as Address, entryPointVersion: '0.9' as never, chainId: CHAIN_ID });
    const hex = (v: bigint, n: number) => v.toString(16).padStart(n * 2, '0');
    return { userOp: { sender, nonce: '7', initCode: '0x', callData, accountGasLimits: `0x${hex(500000n, 16)}${hex(300000n, 16)}`, preVerificationGas: '60000', gasFees: `0x${hex(1n, 16)}${hex(3n, 16)}`, paymasterAndData: `${PM}${hex(50000n, 16)}${hex(0n, 16)}`, signature: '0x' }, userOpHash };
  };
  const fetchImpl = async (_u: string, init: RequestInit) => {
    const b = JSON.parse(init.body as string) as { digests?: Hex[]; userOp?: unknown };
    if (b.userOp) { for (const d of [...lastDigests, ...extraApproved]) approved.add(`${sender.toLowerCase()}|${d.toLowerCase()}`); return new Response(JSON.stringify({ ok: true })); }
    lastDigests = b.digests ?? [];
    return new Response(JSON.stringify({ ok: true, ...batchFor(lastDigests) }));
  };
  return { fetchImpl, signHash: async (h: Hex) => { prompts++; void h; return `0x${'cd'.repeat(65)}` as Hex; }, prompts: () => prompts, lastDigests: () => lastDigests };
}

async function runLeg(c: ReturnType<typeof chain>, o: { presented?: { ref: string; wire: Delegation }; supplied?: unknown[]; facts?: Record<string, unknown>; ledger: ReturnType<typeof createMemoryMandateUseLedger>; resume: boolean }) {
  const deps = { readContract: async () => false, authorityReads: c.authority.cache.act, principalFacts: await principalFactsOver((o.facts ?? {}) as never) } as never;
  const keyring = o.presented ? [{ ref: o.presented.ref, wire: o.presented.wire }] : [];
  const approvals = harnessApprovals(deps, env as never, [], (o.supplied ?? []) as never, PERSON, keyring as never, undefined, undefined, PERSON);
  const mandateVerifier = delegationMandateVerifier({
    actor: HARNESS, principalFor: () => PERSON, enforcers: harnessEnforcers(env as never), uses: o.ledger,
    checks: observedDelegationChecks<Delegation>(c.authority.cache.act, (d) => hashDelegation(d, Number(env.CHAIN_ID), DM)),
  });
  const invoked: string[] = [];
  const r = await runIntent(intent, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: plan }]), tools, runRef: 'h12-p7', principal: PERSON.toLowerCase(), onMissingMandate: 'report',
    ...(o.presented ? { presented: o.presented } : {}),
    ...(o.supplied ? { supplied: o.supplied as never } : {}),
    invoke: async () => { invoked.push(TOOL); return { sealed: true }; },
    ports: {
      mandateVerifier, policyEvaluator: riskLadderPolicy({ discharge: STEP_APPROVAL_DISCHARGE as never }), approvalPort: approvals.port, approvalVerifier: approvals.verifier,
      principalFacts: (deps as { principalFacts: never }).principalFacts,
      runRefs: runRefsFor(env as never, { mandateUses: o.ledger }, PERSON, o.resume),
    },
  } as never);
  return { r, invoked, deps };
}

/** Leg 1 → reply → the Home's ONE prompt → leg 2. `tamper` changes what the Home hands back on the resume. */
async function oneCeremony(opts: { facts?: Record<string, unknown>; tamper?: (supplied: Array<{ stepRef: string; signature: { digest: string; signer: string; signature: string } }>, ctx: { mandateRef: Hex; planDigest: string }) => Promise<{ supplied: unknown[]; alsoApproved?: Hex[] }> } = {}) {
  const c = chain();
  const ledger = createMemoryMandateUseLedger();
  const leg1 = await runLeg(c, { ledger, resume: false, ...(opts.facts ? { facts: opts.facts } : {}) });
  expect(leg1.r.outcome, String(leg1.r.error)).toBe('authority-required');
  const reply = await askReplyFor(env as never, { intent, result: leg1.r, addressee: PERSON, principal: PERSON, deps: { ...(leg1.deps as object), readSubjectRecord: async () => null } as never });
  if (reply.kind !== 'authority_required') throw new Error(`expected authority_required, got ${reply.kind}`);
  const ep = authorizeEndpoint(c.approved, PERSON);
  vi.stubGlobal('fetch', ep.fetchImpl);
  let minted: Awaited<ReturnType<typeof mintApprovedMandate>>;
  try { minted = await mintApprovedMandate(reply as never, ep.signHash, { token: 't' }, []); } finally { vi.unstubAllGlobals(); }
  const wire = { ...minted.wire, salt: BigInt(minted.wire.salt) } as unknown as Delegation;
  const mandateRef = hashDelegation(wire, Number(env.CHAIN_ID), DM);
  let supplied: unknown[] = minted.supplied;
  if (opts.tamper) {
    const t = await opts.tamper(minted.supplied as never, { mandateRef, planDigest: reply.requirement.planDigest as string });
    supplied = t.supplied;
    for (const d of t.alsoApproved ?? []) c.approved.add(`${PERSON.toLowerCase()}|${d.toLowerCase()}`); // she approved it too, on chain
  }
  const leg2 = await runLeg(c, { ledger, resume: true, presented: { ref: mandateRef, wire }, supplied, ...(opts.facts ? { facts: opts.facts } : {}) });
  return { reply, minted, leg2, prompts: ep.prompts(), approvedInOne: ep.lastDigests(), mandateRef };
}

describe('H12 point 7 — one prompt, then the act completes', () => {
  it('the reply offers her approval of the step; her ONE operation approves the mandate and it; the resume completes', async () => {
    const out = await oneCeremony();
    expect(out.reply.stepApproval).toMatchObject({ approver: PERSON.toLowerCase(), stepRef: 's0', toolId: TOOL, capabilityId: TOOL, obligations: [{ kind: 'second-party-approval' }] });
    expect(out.prompts).toBe(1);
    expect(out.approvedInOne).toHaveLength(2);
    expect(out.approvedInOne[0]!.toLowerCase()).toBe(out.mandateRef.toLowerCase());
    expect(out.minted.supplied).toEqual([{ stepRef: 's0', signature: { digest: out.approvedInOne[1], signer: PERSON.toLowerCase(), signature: '0x03' } }]);
    expect(out.leg2.r.outcome, `${out.leg2.r.error ?? ''} ${JSON.stringify(out.leg2.r.prompt ?? '')}`).toBe('completed');
    expect(out.leg2.invoked).toEqual([TOOL]);
    // Counted as HER OWN voice, by the loop's judgement — not by the offer's.
    const receipt = out.leg2.r.receipts.find((x: { stepRef?: string }) => x.stepRef === 's0') as { approvedBy?: Array<{ approver: string; ownVoice?: unknown }> } | undefined;
    expect(receipt?.approvedBy?.map((a) => a.approver)).toEqual([PERSON.toLowerCase()]);
    expect(receipt?.approvedBy?.[0]?.ownVoice).toBeTruthy();
  });
});

describe('H12 point 7 — negative twins', () => {
  it('an approval bound to ANOTHER mandate (approved on chain too) is not her approval of this step: the resume parks, nothing runs', async () => {
    const out = await oneCeremony({
      tamper: async (s, ctx) => {
        const other = await stepApprovalDigests({ approver: PERSON, stepRef: 's0', toolId: TOOL, capabilityId: TOOL, args: plan[0]!.args, obligations: [{ kind: 'second-party-approval' }] }, `0x${'77'.repeat(32)}`, ctx.planDigest);
        return { supplied: [{ ...s[0]!, signature: { ...s[0]!.signature, digest: other[0]! } }], alsoApproved: other };
      },
    });
    expect(out.leg2.invoked).toEqual([]);
    expect(out.leg2.r.outcome).not.toBe('completed');
  });
  it('an approval of ANOTHER step under this mandate (approved on chain too) is refused: nothing runs', async () => {
    const out = await oneCeremony({
      tamper: async (s, ctx) => {
        const other = await stepApprovalDigests({ approver: PERSON, stepRef: 's1', toolId: TOOL, capabilityId: TOOL, args: plan[0]!.args, obligations: [{ kind: 'second-party-approval' }] }, ctx.mandateRef, ctx.planDigest);
        return { supplied: [{ ...s[0]!, signature: { ...s[0]!.signature, digest: other[0]! } }], alsoApproved: other };
      },
    });
    expect(out.leg2.invoked).toEqual([]);
    expect(out.leg2.r.outcome).not.toBe('completed');
  });
  it('a resume that carries NO approval still parks for her signature (the second prompt, as before): nothing runs', async () => {
    const out = await oneCeremony({ tamper: async () => ({ supplied: [] }) });
    expect(out.leg2.invoked).toEqual([]);
    expect(out.leg2.r.outcome).toBe('suspended');
    expect(out.leg2.r.prompt?.kind).toBe('signature');
  });
  it('an approval whose hash her account never approved does not verify: nothing runs', async () => {
    const c = chain();
    void c;
    const out = await oneCeremony({ tamper: async (s) => ({ supplied: [{ ...s[0]!, signature: { ...s[0]!.signature, digest: `0x${'66'.repeat(32)}` } }] }) });
    expect(out.leg2.invoked).toEqual([]);
  });
  it('NO OFFER when her own voice would not count (no passkey): she is asked after, as before — never an approval that cannot count', async () => {
    const c = chain();
    const ledger = createMemoryMandateUseLedger();
    const leg1 = await runLeg(c, { ledger, resume: false, facts: { [PERSON.toLowerCase()]: { passkeys: 0 } } });
    const reply = await askReplyFor(env as never, { intent, result: leg1.r, addressee: PERSON, principal: PERSON, deps: { ...(leg1.deps as object), readSubjectRecord: async () => null } as never });
    expect(reply.kind).toBe('authority_required');
    expect((reply as { stepApproval?: unknown }).stepApproval).toBeUndefined();
  });
  it('NO OFFER when the asker is not the delegator (an organization\'s or a treasury\'s act): its operation cannot approve for her', async () => {
    const c = chain();
    const leg1 = await runLeg(c, { ledger: createMemoryMandateUseLedger(), resume: false });
    const reply = await askReplyFor(env as never, { intent, result: leg1.r, addressee: PERSON, principal: '0x00000000000000000000000000000000000000b0' as Address, deps: { ...(leg1.deps as object), readSubjectRecord: async () => null } as never });
    expect((reply as { stepApproval?: unknown }).stepApproval).toBeUndefined();
  });
});
