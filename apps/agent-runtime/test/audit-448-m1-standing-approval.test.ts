// REVIEW M-1 (pin bump): an act-as-me PAYMENT runs under her TREASURY's standing wire; the treasury is the chain's root and
// `judgeApprovals` never counts a root as its own second party — the run ended `denied` with no prompt. The second voice
// is now her PERSON's signed STANDING APPROVAL of that wire (issued by the template; or, for a wire issued before, asked
// for ONCE at her Home and kept in her vault). With a REAL standing wire (`buildStandingWire`), the REAL loop's ladder
// (`riskLadderPolicy` → port → `judgeApprovals` with the verifier) and the chain evidence the verifier produces.
// NEGATIVE TWIN (the reviewer's PoC): with the standing wire alone the run is never `denied` — it parks on a signable
// prompt; and with the record the payment runs. Twins: another wire / payee / cap, expired, revoked with the wire, a
// non-steward signer, the treasury itself.
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec, type MandateVerifier } from '@agenticprimitives/orchestration';
import { riskLadderPolicy } from '@agenticprimitives/harness';
import { buildStandingWire, signedStandingWire, hashDelegation } from '@agenticprimitives/delegation';
import { STANDING_APPROVAL_TYPE, standingApprovalDigest, type StandingApprovalV1 } from '@agenticprimitives/harness';
import { createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
import { observedFromReadContract, principalFactsOver } from './helpers/observed-chain.js';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, runRefsFor } = await import('../src/harness-run.js');

const PERSON = '0x00000000000000000000000000000000000000a1';
const TREASURY = '0x00000000000000000000000000000000000000c1';
const STRANGER = '0x00000000000000000000000000000000000000e1';
const ACT_KEY = '0x00000000000000000000000000000000000000b1';
const HARNESS = '0x00000000000000000000000000000000000000d1';
const PAYEE = '0x00000000000000000000000000000000000000f1';
const ASSET = '0x0000000000000000000000000000000000000ff1';
const CHAIN = 34348; const DM = '0x0000000000000000000000000000000000000010';
const E = { delegationManager: DM, timestamp: '0x0000000000000000000000000000000000000011', value: '0x0000000000000000000000000000000000000012', allowedTargets: '0x0000000000000000000000000000000000000022', allowedMethods: '0x0000000000000000000000000000000000000033', payment: '0x0000000000000000000000000000000000000044', digestBinding: '0x00000000000000000000000000000000000000d9' };
const env = { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM, TIMESTAMP_ENFORCER: E.timestamp, VALUE_ENFORCER: E.value, ALLOWED_TARGETS_ENFORCER: E.allowedTargets, ALLOWED_METHODS_ENFORCER: E.allowedMethods, PAYMENT_ENFORCER: E.payment, DIGEST_BINDING_ENFORCER: E.digestBinding, UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40) } as never;

const { standing } = buildStandingWire({ template: 'act-as-me', delegator: TREASURY as never, delegate: ACT_KEY as never, capability: 'treasury.payment.execute', payment: { payee: PAYEE as never, asset: ASSET as never, maxAmount: 5_000_000n }, validForSeconds: 30 * 86400, enforcers: E as never, chainId: CHAIN, delegationManager: DM as never });
const wire = signedStandingWire(standing, `0x${'ab'.repeat(65)}`);
const WIRE_REF = wire.ref.toLowerCase();
const CHILD_REF = `0x${'2'.repeat(64)}`;
const keyring = [{ ref: CHILD_REF, wire: { delegator: ACT_KEY, delegate: HARNESS, authority: wire.ref, caveats: [] } }, { ref: wire.ref, wire: wire.wire }] as never;
const body = (over: Partial<StandingApprovalV1> = {}) => ({ type: STANDING_APPROVAL_TYPE, chainId: CHAIN, wireRef: WIRE_REF, capability: 'treasury.payment.execute', payee: PAYEE, asset: ASSET, maxAmount: '5000000', validUntil: Number(standing.requirement.validUntil), approver: PERSON, ...over }) as StandingApprovalV1;
const signed = (over: Partial<StandingApprovalV1> = {}) => { const b = body(over); return { ...b, signature: standingApprovalDigest(b) } as StandingApprovalV1; };

// A stand-in signature verifies only for the digest it was made for (the digest itself); who signed is what the record names.
function deps(revoked = false) {
  const readContract = async (c: { functionName: string; args: readonly unknown[] }) => {
    if (c.functionName === 'isRevoked') return revoked;
    if (c.functionName === 'isValidSig') { const [, digest, sig] = c.args as [string, string, string]; return String(sig).toLowerCase() === String(digest).toLowerCase(); }
    return false;
  };
  // aims-w2 H2 — the mandate checks read through the REAL observation cache over this same chain.
  return { readContract, authorityReads: observedFromReadContract(readContract as never, env as never) } as never;
}
const stewardOfTreasury = async (role: string, approver: string, party: string) => role === 'steward' && party.toLowerCase() === TREASURY && approver.toLowerCase() === PERSON;
const tools: ToolSpec[] = [{ id: 'treasury.payment.execute', description: 'pay', capability: { id: 'treasury.payment.execute', action: 'execute', resourceArg: 'asset', authorityArg: 'payer', redeemsOnChain: true }, risk: 'high', inputSchema: { type: 'object', properties: { payer: {}, payee: {}, asset: {}, usdc: {} } } }];
const plan = [{ id: 's0', toolId: 'treasury.payment.execute', args: { payer: TREASURY, payee: PAYEE, asset: ASSET, usdc: '5' } }];
// The mandate verifier's verdict, as the harness verifier gives it for this chain: allowed, root = the treasury.
const allowAsChain: MandateVerifier = { async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: CHILD_REF, intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, chain: { accountabilityRoot: TREASURY, actingAgent: HARNESS, links: [{ ref: WIRE_REF, delegator: TREASURY, delegate: ACT_KEY }, { ref: CHILD_REF, delegator: ACT_KEY, delegate: HARNESS }] } } } as never; } };
// aims-w2 H12 — the principal's SOURCED facts: the treasury is a treasury chartered under her; she is a Person.
const facts = await principalFactsOver({ [TREASURY]: { type: 'treasury', charteredUnder: [{ owner: PERSON }], name: 'alice.treasury' }, [PERSON]: {} });

async function pay(opts: { standingApprovals?: unknown[]; kept?: StandingApprovalV1 | null; supplied?: unknown[]; revoked?: boolean; now?: number } = {}) {
  const paid: string[] = []; const keptNow: StandingApprovalV1[] = [];
  const a = harnessApprovals(deps(opts.revoked), env, [], (opts.supplied ?? []) as never, PERSON as never, keyring, stewardOfTreasury, undefined, PERSON, {
    ...(opts.standingApprovals ? { standingApprovals: opts.standingApprovals } : {}),
    readStandingApproval: async () => opts.kept ?? null,
    keepStandingApproval: async (r) => { keptNow.push(r); },
    ...(opts.now ? { now: () => opts.now! } : {}),
  });
  const r = await runIntent({ goal: 'pay 5 usdc' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: plan }]), tools, runRef: 'r1',
    presented: { ref: CHILD_REF, wire: {} }, ...(opts.supplied ? { supplied: opts.supplied as never } : {}),
    invoke: async () => { paid.push('paid'); return { paid: true }; },
    ports: { mandateVerifier: allowAsChain, policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier, principalFacts: facts, runRefs: runRefsFor(env, { mandateUses: createMemoryMandateUseLedger() }, PERSON, false) },
  });
  return { r, paid, keptNow };
}

describe('act-as-me: her person\'s standing approval is the second voice (REVIEW M-1)', () => {
  it('NEGATIVE TWIN: the standing wire alone never ends denied — the run parks on a signable prompt for her, at her Home', async () => {
    const { r, paid } = await pay();
    expect(paid).toEqual([]);
    expect(r.outcome).toBe('suspended');
    const p = r.prompt as { kind: string; signer: string; digest: string; payload: { standingApproval: unknown } };
    expect(p.kind).toBe('signature');
    expect(p.signer).toBe(PERSON);
    expect(p.digest).toBe(standingApprovalDigest(body()).toLowerCase());
  });
  it('the template\'s record, presented with the turn, discharges it: the payment runs once', async () => {
    const { r, paid } = await pay({ standingApprovals: [signed()] });
    expect(r.outcome, r.error).toBe('completed');
    expect(paid).toEqual(['paid']);
  });
  it('a wire issued before: ONE signature at her Home creates the record (kept in her vault) and the same run pays', async () => {
    const first = await pay();
    const p = first.r.prompt as { digest: string; stepRef: string };
    const second = await pay({ supplied: [{ stepRef: p.stepRef, signature: { digest: p.digest, signer: PERSON, signature: p.digest } }] });
    expect(second.r.outcome, second.r.error).toBe('completed');
    expect(second.paid).toEqual(['paid']);
    expect(second.keptNow).toHaveLength(1);
    expect(second.keptNow[0]!.wireRef).toBe(WIRE_REF);
    // …and from then on the kept record answers without a prompt
    expect((await pay({ kept: second.keptNow[0]! })).paid).toEqual(['paid']);
  });
  it('a record kept BEFORE H12 (keccak over JSON, no chain id) is not one: she is asked to sign again — parked, never denied, never a 500', async () => {
    const { chainId: _c, ...old } = signed();
    const { r, paid } = await pay({ kept: old as never });
    expect(paid).toEqual([]);
    expect(r.outcome).toBe('suspended');
    expect((r.prompt as { digest: string }).digest).toBe(standingApprovalDigest(body()).toLowerCase());
  });
  it('NEGATIVE TWIN: a record signed for another chain discharges nothing', async () => {
    const b = body({ chainId: 1 });
    const { r, paid } = await pay({ standingApprovals: [{ ...b, signature: standingApprovalDigest(b) }] });
    expect(paid).toEqual([]);
    expect(r.outcome).not.toBe('completed');
  });
  it.each([
    ['another wire', { standingApprovals: [signed({ wireRef: `0x${'7'.repeat(64)}` })] }],
    ['another payee', { standingApprovals: [signed({ payee: STRANGER })] }],
    ['another cap', { standingApprovals: [signed({ maxAmount: '9000000' })] }],
    ['expired', { standingApprovals: [signed({ validUntil: 1 })] }],
    ['revoked with the wire', { standingApprovals: [signed()], revoked: true }],
    ['signed by a non-steward', { standingApprovals: [signed({ approver: STRANGER })] }],
    ['signed by the treasury itself', { standingApprovals: [signed({ approver: TREASURY })] }],
    ['a signature over something else', { standingApprovals: [{ ...signed(), signature: '0xdead' }] }],
  ])('a standing approval for %s discharges nothing and nothing is paid', async (_why, o) => {
    const { r, paid } = await pay(o as never);
    expect(paid).toEqual([]);
    expect(r.outcome).not.toBe('completed');
  });
  it('the wire\'s own digest is what the record is bound to (sanity: the keyring\'s parent is the built wire)', () => {
    expect(WIRE_REF).toBe(hashDelegation(wire.wire as never, CHAIN, DM as never).toLowerCase());
  });
});
