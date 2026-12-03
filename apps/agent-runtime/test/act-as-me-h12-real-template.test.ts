// aims-w2 H12 (spec 448 §0; REVIEW-HOME-pin-bump M-1) — the act-as-me payment, end to end across the two builders.
// Real: the Home's act-as-me template (`buildActAsMeSet` → `signActAsMeSet`, which now signs the harness's EIP-712
// standing approval with her PERSON's key), the runtime's approval port + verifier (`harnessApprovals`), the runtime's
// principal-facts reader and run-reference ledger, orchestration's loop and `judgeApprovals`, chain-state's observation
// cache. Stand-ins: the chain client (it recovers ECDSA signatures against the keys below) and the mandate verifier's
// allow (its chain judgement is tested in the H2 suite; here the question is the SECOND VOICE).
// NEGATIVE TWINS: the record with its cap raised after she signed; the treasury's own signature in her place.
import { describe, it, expect } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverAddress, type Address, type Hex } from 'viem';
import { runIntent, createRuleBasedPlanner, type ToolSpec, type MandateVerifier } from '@agenticprimitives/orchestration';
import { riskLadderPolicy } from '@agenticprimitives/harness';
import { createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
import { estateAuthority } from '@ap-home/shared/authority-observations';
import { stubChainClient, principalFactsOver } from './helpers/observed-chain.js';
import { wranglerVars } from '../../../scripts/estate-shape.mts';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, runRefsFor, harnessEnforcers } = await import('../src/harness-run.js');
const { buildActAsMeSet, signActAsMeSet, PAYMENT_CAPABILITY } = await import('../../home/src/lib/act-as-me');

const env = wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'faithnet') as Record<string, string>;
const PERSON_KEY = privateKeyToAccount(`0x${'a1'.repeat(32)}`);
const TREASURY_KEY = privateKeyToAccount(`0x${'c1'.repeat(32)}`);
const PERSON = '0x00000000000000000000000000000000000a11ce' as Address;
const TREASURY = '0x000000000000000000000000000000000000c0fe' as Address;
const ACT_KEY = '0x00000000000000000000000000000000000000b1' as Address;
const HARNESS = (env.HARNESS_AGENT_SA ?? '0x00000000000000000000000000000000000000d1').toLowerCase() as Address;
const PAYEE = '0x00000000000000000000000000000000000000f1' as Address;
const ASSET = '0x0000000000000000000000000000000000000ff1' as Address;
const keyOf: Record<string, typeof PERSON_KEY> = { [PERSON.toLowerCase()]: PERSON_KEY, [TREASURY.toLowerCase()]: TREASURY_KEY };

// Her chain: each account answers ERC-1271 for its custodian's key.
const client = stubChainClient({ isValidSig: async (signer, digest, sig) => !!keyOf[signer.toLowerCase()] && (await recoverAddress({ hash: digest, signature: sig })).toLowerCase() === keyOf[signer.toLowerCase()]!.address.toLowerCase() });
const deps = { readContract: async () => false, authorityReads: estateAuthority(env as never, { client })!.cache.act } as never;

async function templateWires() {
  const set = buildActAsMeSet(PERSON, ACT_KEY, [{ capability: PAYMENT_CAPABILITY, payment: { treasury: TREASURY, payee: PAYEE, asset: ASSET, maxAmount: 5_000_000n } }] as never);
  const wires = await signActAsMeSet(set, { mode: 'each', sign: async (delegator, digest) => keyOf[delegator.toLowerCase()]!.sign({ hash: digest }) });
  return wires.find((w) => w.capability === PAYMENT_CAPABILITY)!;
}

const tools: ToolSpec[] = [{ id: 'treasury.payment.execute', description: 'pay', capability: { id: 'treasury.payment.execute', action: 'execute', resourceArg: 'asset', authorityArg: 'payer', redeemsOnChain: true }, risk: 'high', inputSchema: { type: 'object', properties: { payer: {}, payee: {}, asset: {}, usdc: {} } } }];
const plan = [{ id: 's0', toolId: 'treasury.payment.execute', args: { payer: TREASURY.toLowerCase(), payee: PAYEE, asset: ASSET, usdc: '5' } }];
const CHILD_REF = `0x${'2'.repeat(64)}`;

async function pay(approval: unknown, o: { present?: boolean; kept?: Map<string, unknown>; supplied?: unknown[]; pw?: Awaited<ReturnType<typeof templateWires>> } = {}) {
  const pw = o.pw ?? await templateWires();
  const keyring = [{ ref: CHILD_REF, wire: { delegator: ACT_KEY, delegate: HARNESS, authority: pw.ref, caveats: [] } }, { ref: pw.ref, wire: pw.wire }] as never;
  const allow: MandateVerifier = { async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: CHILD_REF, intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, chain: { accountabilityRoot: TREASURY.toLowerCase(), actingAgent: HARNESS, links: [{ ref: pw.ref.toLowerCase(), delegator: TREASURY.toLowerCase(), delegate: ACT_KEY }, { ref: CHILD_REF, delegator: ACT_KEY, delegate: HARNESS }] } } } as never; } };
  const stewardOfTreasury = async (role: string, approver: string, party: string) => role === 'steward' && party.toLowerCase() === TREASURY.toLowerCase() && approver.toLowerCase() === PERSON.toLowerCase();
  const kept = o.kept;
  const a = harnessApprovals(deps, env as never, [], (o.supplied ?? []) as never, PERSON, keyring, stewardOfTreasury, undefined, PERSON, {
    standingApprovals: o.present === false ? [] : [approval ?? pw.approval],
    readStandingApproval: async (who: string, wireRef: string) => kept?.get(`${who.toLowerCase()}|${wireRef.toLowerCase()}`) ?? null,
    ...(kept ? { keepStandingApproval: async (rec: { approver: string; wireRef: string }) => { kept.set(`${rec.approver.toLowerCase()}|${rec.wireRef.toLowerCase()}`, rec); } } : {}),
  });
  const paid: string[] = [];
  const r = await runIntent({ goal: 'pay 5 usdc' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: plan }]), tools, runRef: 'r1', principal: PERSON.toLowerCase(),
    presented: { ref: CHILD_REF, wire: {} },
    ...(o.supplied ? { supplied: o.supplied as never } : {}),
    invoke: async () => { paid.push('paid'); return { paid: true }; },
    ports: {
      mandateVerifier: allow, policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier,
      principalFacts: await principalFactsOver({ [TREASURY.toLowerCase()]: { type: 'treasury', charteredUnder: [{ owner: PERSON.toLowerCase() }], name: 'alice.treasury' } }),
      runRefs: runRefsFor(env as never, { mandateUses: createMemoryMandateUseLedger() }, PERSON, false),
    },
  });
  return { r, paid, pw };
}

describe('H12 — act-as-me: the Home template\'s EIP-712 standing approval is her second voice at the runtime', () => {
  it('the deployment the test reads is the Home\'s (same enforcers): the template\'s wire is a standing wire here', async () => {
    const pw = await templateWires();
    expect(String(pw.wire.caveats.at(-1)?.enforcer ?? '').toLowerCase()).not.toBe('');
    expect(harnessEnforcers(env as never).digestBinding.toLowerCase()).toBeTruthy();
    expect(pw.approval).toMatchObject({ type: 'ap.standing-approval.v1', chainId: 34348, approver: PERSON.toLowerCase(), maxAmount: '5000000' });
  });
  it('her signed standing approval, presented with the turn, discharges the payment: it runs once', async () => {
    const { r, paid } = await pay(undefined);
    expect(r.outcome, r.error).toBe('completed');
    expect(paid).toEqual(['paid']);
  });
  it('NEGATIVE TWIN: the record with its cap raised after she signed discharges nothing', async () => {
    const pw = await templateWires();
    const { paid, r } = await pay({ ...pw.approval, maxAmount: '9000000' });
    expect(paid).toEqual([]);
    expect(r.outcome).not.toBe('completed');
  });
  it('NEGATIVE TWIN: the TREASURY signing the approval in her place is the root approving itself — refused', async () => {
    const pw = await templateWires();
    const body = { ...pw.approval!, approver: TREASURY.toLowerCase() };
    const { standingApprovalDigest } = await import('@agenticprimitives/harness');
    const { signature: _s, ...unsigned } = body;
    const sig = await TREASURY_KEY.sign({ hash: standingApprovalDigest(unsigned as never) as Hex });
    const { paid } = await pay({ ...body, signature: sig });
    expect(paid).toEqual([]);
  });
});

// W2 DEPLOY — `gate:member-payment` (ap-federation) resumed to `kind: prompt`. Its dues wire was issued by a script that
// signed the WIRE and no standing approval (the wire file carries no `approval`), and the gate presents none. Since aims-w2
// M-1 the wire is the treasury ROOT's signature and never its own second party; the second voice is HER signed standing
// approval of that wire. The runtime therefore asks her for it ONCE — that is the second prompt the gate saw — and keeps
// it in her vault, after which no payment under that wire prompts. The product is right; the gate must present her
// standing approval (or answer that one prompt once). These pin that behaviour.
describe('W2 gate:member-payment shape — a standing wire with NO standing approval', () => {
  it('the resume parks ONCE for her standing approval of the wire (her signer, the wire\'s bounds) — nothing paid', async () => {
    const { r, paid, pw } = await pay(undefined, { present: false, kept: new Map() });
    expect(paid).toEqual([]);
    expect(r.outcome).toBe('suspended');
    expect(r.prompt).toMatchObject({ kind: 'signature', signer: PERSON.toLowerCase() });
    expect((r.prompt as { payload?: { standingApproval?: { wireRef?: string; maxAmount?: string } } }).payload?.standingApproval).toMatchObject({ wireRef: pw.ref.toLowerCase(), maxAmount: '5000000' });
  });
  it('answered once, it is kept in her vault: that payment runs, and the NEXT one under the same wire runs with no prompt', async () => {
    const kept = new Map<string, unknown>();
    const pw = await templateWires(); // ONE wire, as she issued it once
    const first = await pay(undefined, { present: false, kept, pw });
    const digest = (first.r.prompt as { digest: Hex }).digest;
    const signature = await PERSON_KEY.sign({ hash: digest });
    const answered = await pay(undefined, { present: false, kept, supplied: [{ stepRef: 's0', signature: { digest, signer: PERSON.toLowerCase(), signature } }], pw });
    expect(answered.r.outcome, JSON.stringify(answered.r.prompt ?? answered.r.error)).toBe('completed');
    expect(kept.size).toBe(1);
    const next = await pay(undefined, { present: false, kept, pw });
    expect(next.r.outcome, next.r.error).toBe('completed');
    expect(next.paid).toEqual(['paid']);
  });
  it('NEGATIVE TWIN: the TREASURY answering that prompt in her place discharges nothing', async () => {
    const kept = new Map<string, unknown>();
    const pw = await templateWires(); // ONE wire, as she issued it once
    const first = await pay(undefined, { present: false, kept, pw });
    const digest = (first.r.prompt as { digest: Hex }).digest;
    const signature = await TREASURY_KEY.sign({ hash: digest });
    const answered = await pay(undefined, { present: false, kept, supplied: [{ stepRef: 's0', signature: { digest, signer: TREASURY.toLowerCase(), signature } }], pw });
    expect(answered.paid).toEqual([]);
    expect(kept.size).toBe(0);
  });
});
