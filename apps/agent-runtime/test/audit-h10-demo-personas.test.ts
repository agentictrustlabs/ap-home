// Owner rule 2026-12-02: no fix may cost a demo persona a flow on a dev estate. With the REQUIRED, chained audit store
// (aims-w2 H10) on a healthy store, the three flows the personas use still work: the demo steward's approval of a
// passkey-less persona's act, a treasury payment under an act-as-me standing wire, and an ordinary Ask.
// Real: the runtime's approval port + verifier (`harnessApprovals`), the run-reference ledger, the principal-facts
// reader, orchestration's loop and `judgeApprovals`, chain-state's observation cache, `buildStandingWire`, the gate and
// the chain writer over SQLite. Stand-ins: the chain client's answers; the tool effects (counters).
// NEGATIVE TWIN per flow: the same flow with the store down is refused before its effect (the ask still answers).
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec, type MandateVerifier, type RunPorts } from '@agenticprimitives/orchestration';
import { riskLadderPolicy, STANDING_APPROVAL_TYPE, standingApprovalDigest, type StandingApprovalV1 } from '@agenticprimitives/harness';
import { buildStandingWire, signedStandingWire, createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
import { AuditChainWriter, chainedAuditSinkOver } from '../src/audit-chain.js';
import { harnessAuditGate } from '../src/harness-audit.js';
import { sqliteD1, memoryHeadStore, type SqliteD1 } from './helpers/audit-store.js';
import { observedActReads, observedFromReadContract, principalFactsOver } from './helpers/observed-chain.js';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, runRefsFor } = await import('../src/harness-run.js');

function auditStore(down = false): { d: SqliteD1; gate: ReturnType<typeof harnessAuditGate> } {
  const d = sqliteD1(); d.down = down;
  const gate = harnessAuditGate({ sink: chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), 'runtime:dev')), actor: '0x' + 'd'.repeat(40), runRef: 'r1', log: () => undefined });
  return { d, gate };
}
const actions = (d: SqliteD1) => (d.sqlite.prepare('SELECT action FROM audit_events ORDER BY chain_seq').all() as Array<{ action: string }>).map((x) => x.action);
const gated = (gate: ReturnType<typeof harnessAuditGate>, ports: Partial<RunPorts>): Partial<RunPorts> => ({
  ...ports,
  ...(ports.mandateVerifier ? { mandateVerifier: gate.verifier(ports.mandateVerifier) } : {}),
  ...(ports.approvalVerifier ? { approvalVerifier: gate.approvalVerifier(ports.approvalVerifier) } : {}),
  receiptSink: gate.receiptSink(),
});

// ── 1. the demo steward approves a passkey-less persona's act (demo-steward-h12) ──────────────────────────────────
const MAYA = '0x' + 'a'.repeat(40); const STEWARD = '0x' + '5'.repeat(40);
const stewardEnv = { ESTATE_STAGE: 'development', DEMO_APPROVAL_STEWARD: STEWARD, CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const addPasskey: ToolSpec[] = [{ id: 'security.credential.add', description: 'add', capability: { id: 'security.credential.add', action: 'add' }, risk: 'high', selfAuthorized: true, inputSchema: { type: 'object', properties: { kind: {} } } }];
async function stewardTurn(o: { approvals?: unknown[]; ledger: ReturnType<typeof createMemoryMandateUseLedger>; continues: boolean; store: ReturnType<typeof auditStore> }) {
  const principalFacts = await principalFactsOver({ [MAYA]: { passkeys: 0, name: 'maya.me' } });
  const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }), principalFacts } as never;
  const a = harnessApprovals(deps, stewardEnv, (o.approvals ?? []) as never, [], MAYA as never, [], async (role, approver, party) => role === 'steward' && party === MAYA && approver === STEWARD, undefined, MAYA);
  const added: string[] = [];
  const raw = await runIntent({ goal: 'add a passkey' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: [{ id: 's0', toolId: 'security.credential.add', args: { kind: 'passkey' } }] }]), tools: addPasskey, runRef: 'r1', principal: MAYA,
    invoke: o.store.gate.invoke(async (_t, args) => { added.push(String(args.kind)); return { added: true }; }, (id) => addPasskey.find((t) => t.id === id)),
    ports: gated(o.store.gate, { policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier, principalFacts, runRefs: runRefsFor(stewardEnv, { mandateUses: o.ledger }, MAYA, o.continues) }) as RunPorts,
  });
  return { r: o.store.gate.finish(raw), added };
}

describe('demo persona flows with the required audit store', () => {
  it('the steward approval flow: parked for the steward, signed, the act runs once — its approval and act are on the chain', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await stewardTurn({ ledger, continues: false, store: auditStore() });
    expect(first.r.outcome).toBe('suspended');
    const p = first.r.prompt as { signer: string; digest: string };
    expect(p.signer).toBe(STEWARD);
    const store = auditStore();
    const second = await stewardTurn({ ledger, continues: true, store, approvals: [{ approver: STEWARD, digest: p.digest, signature: '0x' + 'ee'.repeat(65) }] });
    expect(second.r.outcome, second.r.error).toBe('completed');
    expect(second.added).toEqual(['passkey']);
    expect(actions(store.d)).toEqual(expect.arrayContaining(['harness.approval.accept', 'harness.act.begin', 'harness.step.executed']));
  });
  it('NEGATIVE TWIN: the steward\'s signature with the store down — the approval does not count and nothing is added', async () => {
    const ledger = createMemoryMandateUseLedger();
    const p = (await stewardTurn({ ledger, continues: false, store: auditStore() })).r.prompt as { digest: string };
    const second = await stewardTurn({ ledger, continues: true, store: auditStore(true), approvals: [{ approver: STEWARD, digest: p.digest, signature: '0x' + 'ee'.repeat(65) }] });
    expect(second.added).toEqual([]);
    expect(second.r.outcome).not.toBe('completed');
  });
});

// ── 2. a treasury payment under an act-as-me standing wire (audit-448-m1) ─────────────────────────────────────────
const PERSON = '0x00000000000000000000000000000000000000a1'; const TREASURY = '0x00000000000000000000000000000000000000c1';
const ACT_KEY = '0x00000000000000000000000000000000000000b1'; const HARNESS = '0x00000000000000000000000000000000000000d1';
const PAYEE = '0x00000000000000000000000000000000000000f1'; const ASSET = '0x0000000000000000000000000000000000000ff1';
const CHAIN = 34348; const DM = '0x0000000000000000000000000000000000000010';
const E = { delegationManager: DM, timestamp: '0x0000000000000000000000000000000000000011', value: '0x0000000000000000000000000000000000000012', allowedTargets: '0x0000000000000000000000000000000000000022', allowedMethods: '0x0000000000000000000000000000000000000033', payment: '0x0000000000000000000000000000000000000044', digestBinding: '0x00000000000000000000000000000000000000d9' };
const payEnv = { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM, TIMESTAMP_ENFORCER: E.timestamp, VALUE_ENFORCER: E.value, ALLOWED_TARGETS_ENFORCER: E.allowedTargets, ALLOWED_METHODS_ENFORCER: E.allowedMethods, PAYMENT_ENFORCER: E.payment, DIGEST_BINDING_ENFORCER: E.digestBinding, UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40) } as never;
const { standing } = buildStandingWire({ template: 'act-as-me', delegator: TREASURY as never, delegate: ACT_KEY as never, capability: 'treasury.payment.execute', payment: { payee: PAYEE as never, asset: ASSET as never, maxAmount: 5_000_000n }, validForSeconds: 30 * 86400, enforcers: E as never, chainId: CHAIN, delegationManager: DM as never });
const wire = signedStandingWire(standing, `0x${'ab'.repeat(65)}`);
const CHILD_REF = `0x${'2'.repeat(64)}`;
const keyring = [{ ref: CHILD_REF, wire: { delegator: ACT_KEY, delegate: HARNESS, authority: wire.ref, caveats: [] } }, { ref: wire.ref, wire: wire.wire }] as never;
const approvalBody = { type: STANDING_APPROVAL_TYPE, chainId: CHAIN, wireRef: wire.ref.toLowerCase(), capability: 'treasury.payment.execute', payee: PAYEE, asset: ASSET, maxAmount: '5000000', validUntil: Number(standing.requirement.validUntil), approver: PERSON } as StandingApprovalV1;
const standingApproval = { ...approvalBody, signature: standingApprovalDigest(approvalBody) } as StandingApprovalV1;
const payTools: ToolSpec[] = [{ id: 'treasury.payment.execute', description: 'pay', capability: { id: 'treasury.payment.execute', action: 'execute', resourceArg: 'asset', authorityArg: 'payer', redeemsOnChain: true }, risk: 'high', inputSchema: { type: 'object', properties: { payer: {}, payee: {}, asset: {}, usdc: {} } } }];
const allowAsChain: MandateVerifier = { async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: CHILD_REF, intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, chain: { accountabilityRoot: TREASURY, actingAgent: HARNESS, links: [{ ref: wire.ref.toLowerCase(), delegator: TREASURY, delegate: ACT_KEY }, { ref: CHILD_REF, delegator: ACT_KEY, delegate: HARNESS }] } } } as never; } };

async function payUnderStandingWire(store: ReturnType<typeof auditStore>) {
  const readContract = async (c: { functionName: string; args: readonly unknown[] }) => {
    if (c.functionName === 'isRevoked') return false;
    if (c.functionName === 'isValidSig') { const [, digest, sig] = c.args as [string, string, string]; return String(sig).toLowerCase() === String(digest).toLowerCase(); }
    return false;
  };
  const deps = { readContract, authorityReads: observedFromReadContract(readContract as never, payEnv) } as never;
  const facts = await principalFactsOver({ [TREASURY]: { type: 'treasury', charteredUnder: [{ owner: PERSON }], name: 'alice.treasury' }, [PERSON]: {} });
  const a = harnessApprovals(deps, payEnv, [], [], PERSON as never, keyring, async (role, approver, party) => role === 'steward' && party.toLowerCase() === TREASURY && approver.toLowerCase() === PERSON, undefined, PERSON, { standingApprovals: [standingApproval], readStandingApproval: async () => null, keepStandingApproval: async () => undefined });
  const paid: string[] = [];
  const raw = await runIntent({ goal: 'pay 5 usdc' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: [{ id: 's0', toolId: 'treasury.payment.execute', args: { payer: TREASURY, payee: PAYEE, asset: ASSET, usdc: '5' } }] }]), tools: payTools, runRef: 'r1',
    presented: { ref: CHILD_REF, wire: {} } as never,
    invoke: store.gate.invoke(async () => { paid.push('paid'); return { paid: true }; }, (id) => payTools.find((t) => t.id === id)),
    ports: gated(store.gate, { mandateVerifier: allowAsChain, policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: a.verifier, principalFacts: facts, runRefs: runRefsFor(payEnv, { mandateUses: createMemoryMandateUseLedger() }, PERSON, false) }) as RunPorts,
  });
  return { r: store.gate.finish(raw), paid };
}

describe('a treasury payment under a standing wire, with the required audit store', () => {
  it('pays once; the mandate decision, the standing approval, the act and its receipt are on the chain', async () => {
    const store = auditStore();
    const { r, paid } = await payUnderStandingWire(store);
    expect(r.outcome, r.error).toBe('completed');
    expect(paid).toEqual(['paid']);
    expect(actions(store.d)).toEqual(expect.arrayContaining(['harness.mandate.accept', 'harness.approval.accept', 'harness.act.begin', 'harness.step.executed']));
  });
  it('NEGATIVE TWIN: the same payment with the store down is refused before it pays', async () => {
    const { r, paid } = await payUnderStandingWire(auditStore(true));
    expect(paid).toEqual([]);
    expect(r.outcome).toBe('denied');
  });
});

// ── 3. an ordinary Ask (a read, answered) ────────────────────────────────────────────────────────────────────────
const readTools: ToolSpec[] = [{ id: 'calendar.events.list', description: 'list my events', inputSchema: { type: 'object', properties: {} } }];
async function ask(store: ReturnType<typeof auditStore>) {
  const raw = await runIntent({ goal: 'what is on my calendar' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: [{ id: 's0', toolId: 'calendar.events.list', args: {} }] }]), tools: readTools, runRef: 'r1',
    invoke: store.gate.invoke(async () => ({ events: ['standup'] }), (id) => readTools.find((t) => t.id === id)),
    ports: gated(store.gate, {}) as RunPorts,
  });
  return store.gate.finish(raw);
}
describe('an ordinary Ask', () => {
  it('answers with a healthy store, and writes nothing to it (a read is not an authority event)', async () => {
    const store = auditStore();
    const r = await ask(store);
    expect(r.outcome, r.error).toBe('completed');
    expect(r.steps[0]?.result).toEqual({ events: ['standup'] });
    expect(store.d.sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'audit_events'").get()).toEqual({ n: 0 });
  });
  it('NEGATIVE TWIN: and answers the same with the store down', async () => {
    const r = await ask(auditStore(true));
    expect(r.outcome, r.error).toBe('completed');
  });
});
