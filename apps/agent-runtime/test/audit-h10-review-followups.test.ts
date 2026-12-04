// Review of 5ceec18f (REVIEW-HOME-runtime-audit-sink-h10.md): F1 anchor error → health red, operator re-anchor, plain
// words; F2 one bounded retry of the SAME append; F3 health red when the store is unbound or the object refuses; F7 the
// receipt's evidence digests survive the guardrail; and the two guards the reviewer found untested (M5, M6).
// Real: the loop, the gate, `AuditChainWriter`, `AuditChainDO` itself (driven through `callAuditChain` over a namespace
// that hands requests to a real instance), the guardrail, `verifyAuditChain`, the runtime's approval port + verifier.
import { describe, it, expect, beforeEach } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec, type MandateVerifier, type RunPorts } from '@agenticprimitives/orchestration';
import { riskLadderPolicy } from '@agenticprimitives/harness';
import { createMemoryMandateUseLedger } from '@agenticprimitives/delegation';
import {
  AuditChainWriter, AuditChainDO, ChainAnchorError, chainedAuditSinkOver, chainedAuditSinkFor, runtimeAuditHealth, resetAuditStateCache, verifyRetainedChain,
} from '../src/audit-chain.js';
import { harnessAuditGate, AUDIT_ANCHOR_WORDS, AUDIT_UNRECORDED_WORDS } from '../src/harness-audit.js';
import { resetHealthCache } from '@ap-home/shared/audit-retention';
import { sqliteD1, memoryHeadStore, memoryDoState, type SqliteD1 } from './helpers/audit-store.js';
import { observedActReads, principalFactsOver } from './helpers/observed-chain.js';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { harnessApprovals, runRefsFor } = await import('../src/harness-run.js');

const UNIT = 'runtime:test';
const MARKER = 'm'.repeat(40);
const ev = (id: string, extra: Record<string, unknown> = {}) => ({ id, timestamp: '', action: 'x', outcome: 'success' as const, ...extra });
const rows = (d: SqliteD1) => d.sqlite.prepare('SELECT * FROM audit_events ORDER BY chain_seq').all() as Record<string, unknown>[];
const pay: ToolSpec = { id: 'treasury.payment.execute', description: 'pay', capability: { id: 'treasury.payment.execute', action: 'execute', resourceArg: 'payee', authorityArg: 'payer' }, risk: 'medium', inputSchema: { type: 'object', properties: { payer: {}, payee: {}, usdc: {} } } };
const allow: MandateVerifier = { async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: '0xm', intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, observations: [] } } as never; } };
const twoPayments = [{ id: 's0', toolId: pay.id, args: { payer: '0x' + 'a'.repeat(40), payee: '0x' + 'f'.repeat(40), usdc: '5' } }, { id: 's1', toolId: pay.id, args: { payer: '0x' + 'a'.repeat(40), payee: '0x' + 'f'.repeat(40), usdc: '5' } }];

/** A namespace whose stub hands each request to ONE real `AuditChainDO`; `throwOnce` makes the next fetch throw as the
 *  platform does when an object is reset by a deploy (`retryable: true`). */
function doNamespace(d: SqliteD1, env: Record<string, unknown>) {
  const obj = new AuditChainDO(memoryDoState(), { OPS: d.db, ESTATE_ID: 'test', ...env } as never);
  const ctl = { fetches: 0, throwNext: 0 };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({ fetch: async (url: string, init: RequestInit) => {
      ctl.fetches++;
      if (ctl.throwNext > 0) { ctl.throwNext--; throw Object.assign(new Error('Durable Object reset because its code was updated.'), { retryable: true }); }
      return obj.fetch(new Request(url, init));
    } }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, ctl };
}

beforeEach(() => { resetAuditStateCache(); resetHealthCache(); });

describe('F1 — a chain that lost its newest rows: red, plain words, operator re-anchor', () => {
  async function truncated() {
    const d = sqliteD1(); const heads = memoryHeadStore();
    const w = new AuditChainWriter(d.db as never, heads, UNIT);
    for (let i = 0; i < 4; i++) await w.append(ev(`e${i}`));
    d.sqlite.prepare('DELETE FROM audit_events WHERE chain_seq >= 2').run(); // a Time Travel restore to an earlier point
    return { d, heads, w: new AuditChainWriter(d.db as never, heads, UNIT) };
  }
  it('the refusal is persisted as a flag, the person reads "needs repair by its operator", not "try again shortly"', async () => {
    const { heads, w } = await truncated();
    await expect(w.append(ev('after'))).rejects.toBeInstanceOf(ChainAnchorError);
    expect(heads.flag()?.error).toMatch(/newest rows were removed/);
    expect((await w.state()).anchorError?.error).toMatch(/chain-anchor/);
    const gate = harnessAuditGate({ sink: chainedAuditSinkOver(w), actor: 'h', runRef: 'r1', log: () => undefined });
    const invoked: string[] = [];
    const raw = await runIntent({ goal: 'pay' }, { planner: createRuleBasedPlanner([{ match: () => true, steps: [twoPayments[0]!] }]), tools: [pay], runRef: 'r1', presented: { ref: '0xm', wire: {} } as never,
      invoke: gate.invoke(async (t) => { invoked.push(t); return {}; }, () => pay), ports: { mandateVerifier: gate.verifier(allow), receiptSink: gate.receiptSink() } });
    const r = gate.finish(raw);
    expect(invoked).toEqual([]);
    expect(r.error).toBe(AUDIT_ANCHOR_WORDS);
    expect(r.error).not.toMatch(/Try again shortly/);
  });
  it('NEGATIVE TWIN: a store that is merely down says "try again shortly", not "needs repair"', async () => {
    const d = sqliteD1(); d.down = true;
    const gate = harnessAuditGate({ sink: chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT)), actor: 'h', runRef: 'r1', log: () => undefined });
    const raw = await runIntent({ goal: 'pay' }, { planner: createRuleBasedPlanner([{ match: () => true, steps: [twoPayments[0]!] }]), tools: [pay], runRef: 'r1', presented: { ref: '0xm', wire: {} } as never,
      invoke: gate.invoke(async () => ({}), () => pay), ports: { mandateVerifier: gate.verifier(allow), receiptSink: gate.receiptSink() } });
    expect(gate.finish(raw).error).toBe(AUDIT_UNRECORDED_WORDS);
  });
  it('the operator re-anchors: the first event of the continued chain names the old head and why; the flag clears; acts resume; the whole chain verifies', async () => {
    const { d, heads, w } = await truncated();
    await w.append(ev('refused')).catch(() => undefined);
    const r = await w.reanchor({ reason: 'D1 Time Travel restore of OPS to 10:00 (incident 42)', operator: 'operator:barb' });
    expect(r.previous?.seq).toBe(3);
    expect(r.head.seq).toBe(1);
    expect(heads.flag()).toBeNull();
    const first = rows(d).find((x) => x.action === 'harness.audit.reanchor')!;
    expect(first.chain_seq).toBe(2);
    expect(JSON.parse(String(first.context_json))).toMatchObject({ previousSeq: 3, resumedFromSeq: 1 });
    expect(first.reason).toMatch(/Time Travel/);
    await expect(w.append(ev('after'))).resolves.toMatchObject({ seq: 3 });
    expect((await verifyRetainedChain(d.db as never, UNIT, null, heads.peek()!)).status).toBe('authenticated');
  });
  it('NEGATIVE TWIN: a re-anchor without a reason is refused and the flag stays', async () => {
    const { heads, w } = await truncated();
    await w.append(ev('refused')).catch(() => undefined);
    await expect(w.reanchor({ reason: '  ', operator: 'operator:x' })).rejects.toThrow(/reason/);
    expect(heads.flag()).not.toBeNull();
  });
});

describe('F1 — /health red through the real object after a restart', () => {
  it('a restarted object over a truncated table answers state with the anchor error ⇒ health red', async () => {
    const d = sqliteD1();
    const state = memoryDoState();
    const make = () => new AuditChainDO(state, { OPS: d.db, ESTATE_ID: 'test', A2A_INTERNAL_MARKER: MARKER } as never);
    let obj = make();
    const ns = { idFromName: (n: string) => n, get: () => ({ fetch: (u: string, i: RequestInit) => obj.fetch(new Request(u, i)) }) } as unknown as DurableObjectNamespace;
    const env = { OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: MARKER, ESTATE_ID: 'test' } as never;
    const sink = chainedAuditSinkFor(env)!;
    for (let i = 0; i < 3; i++) await sink.write({ id: `e${i}`, timestamp: new Date().toISOString(), action: 'x', outcome: 'success' });
    d.sqlite.prepare('DELETE FROM audit_events WHERE chain_seq = 2').run();
    obj = make(); // restart (same storage)
    const h = await runtimeAuditHealth(env);
    expect(h.red).toMatch(/re-anchors/);
    await expect(sink.write({ id: 'x1', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).rejects.toThrow(/chain-anchor/);
    // The operator op, through the object (the Worker route adds the AP_OPERATOR_TOKEN check in front of this).
    const res = await obj.fetch(new Request('https://audit-chain/op', { method: 'POST', headers: { 'x-ap-internal': MARKER }, body: JSON.stringify({ op: 'reanchor', reason: 'restore drill', operator: 'operator:test' }) }));
    expect(res.status).toBe(200);
    resetAuditStateCache();
    expect((await runtimeAuditHealth(env)).red).toBeNull();
  });
});

describe('F2 — one bounded retry of the SAME append on a transient failure', () => {
  it('one D1 "overloaded" on the insert: stored once, on the chain', async () => {
    const d = sqliteD1(); d.transientInserts = 1;
    const w = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT);
    await expect(w.append(ev('a'))).resolves.toMatchObject({ seq: 0 });
    expect(rows(d)).toHaveLength(1);
  });
  it('NEGATIVE TWIN: two in a row are refused (bounded), and a non-transient failure is never retried', async () => {
    const d = sqliteD1(); d.transientInserts = 2;
    const w = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT);
    await expect(w.append(ev('a'))).rejects.toThrow(/overloaded/);
    expect(rows(d)).toHaveLength(0);
    d.transientInserts = 0; d.failInserts = true;
    let inserts = 0; const orig = d.db.prepare.bind(d.db);
    (d.db as { prepare: unknown }).prepare = (sql: string) => { if (/^\s*INSERT/i.test(sql)) inserts++; return orig(sql); };
    await expect(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT).append(ev('b'))).rejects.toThrow(/insert failed/);
    expect(inserts).toBe(1); // one insert attempt: a non-transient failure is not retried
  });
  it('the object reset by a deploy (a retryable throw) is called once more by the Worker: stored once', async () => {
    const d = sqliteD1(); const { ns, ctl } = doNamespace(d, { A2A_INTERNAL_MARKER: MARKER });
    const sink = chainedAuditSinkFor({ OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: MARKER } as never)!;
    ctl.throwNext = 1;
    await expect(sink.write({ id: 'a', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).resolves.toBeDefined();
    expect(ctl.fetches).toBe(2);
    expect(rows(d)).toHaveLength(1);
  });
  it('NEGATIVE TWIN: two resets in a row are refused (bounded to one retry)', async () => {
    const d = sqliteD1(); const { ns, ctl } = doNamespace(d, { A2A_INTERNAL_MARKER: MARKER });
    const sink = chainedAuditSinkFor({ OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: MARKER } as never)!;
    ctl.throwNext = 2;
    await expect(sink.write({ id: 'a', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).rejects.toThrow(/reset/);
    expect(ctl.fetches).toBe(2);
  });
});

describe('F3 — /health is red when acts would be refused', () => {
  it('unbound store ⇒ red', async () => {
    expect((await runtimeAuditHealth({ ESTATE_ID: 'test' } as never)).red).toMatch(/no audit store bound/);
  });
  it('the object refuses (the in-Worker marker is missing on the object\'s side) ⇒ red', async () => {
    const d = sqliteD1(); const { ns } = doNamespace(d, {}); // the object has no marker
    expect((await runtimeAuditHealth({ OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: MARKER } as never)).red).toMatch(/refuses: internal only/);
  });
  it('the Worker has no marker ⇒ red', async () => {
    const d = sqliteD1(); const { ns } = doNamespace(d, { A2A_INTERNAL_MARKER: MARKER });
    expect((await runtimeAuditHealth({ OPS: d.db, AUDIT_CHAIN: ns } as never)).red).toMatch(/A2A_INTERNAL_MARKER/);
  });
  it('NEGATIVE TWIN: bound, reachable, anchored ⇒ not red', async () => {
    const d = sqliteD1(); const { ns } = doNamespace(d, { A2A_INTERNAL_MARKER: MARKER });
    const h = await runtimeAuditHealth({ OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: MARKER } as never);
    expect(h.red).toBeNull();
    expect((h.chain as { reachable: boolean }).reachable).toBe(true);
  });
});

describe('F7 — a receipt keeps its evidence digests', () => {
  const hex = `0x${'ab'.repeat(32)}`;
  it('outputDigest, operationId and idempotencyKey are stored as they are', async () => {
    const d = sqliteD1(); const sink = chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT));
    await sink.write({ id: 'r', timestamp: new Date().toISOString(), action: 'harness.step.executed', outcome: 'success', context: { outputDigest: hex, operationId: hex, idempotencyKey: hex } });
    expect(JSON.parse(String(rows(d)[0]!.context_json))).toEqual({ outputDigest: hex, operationId: hex, idempotencyKey: hex });
  });
  it('NEGATIVE TWIN: a 32-byte hex under any other key is still redacted', async () => {
    const d = sqliteD1(); const sink = chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT));
    await sink.write({ id: 'r', timestamp: new Date().toISOString(), action: 'harness.step.executed', outcome: 'success', context: { someKey: hex } });
    expect(String(JSON.parse(String(rows(d)[0]!.context_json)).someKey)).toMatch(/redacted/);
  });
});

describe('the two guards the reviewer found untested', () => {
  it('(M5) a receipt write fails ONCE and the store recovers: the second act of the invocation is still refused', async () => {
    const d = sqliteD1(); const inner = chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT));
    let failed = false;
    const flaky = { ...inner, write: async (e: { action: string }) => { if (!failed && e.action === 'harness.step.executed') { failed = true; throw new Error('D1 down (once)'); } return inner.write(e as never); } } as typeof inner;
    const gate = harnessAuditGate({ sink: flaky, actor: 'h', runRef: 'r1', log: () => undefined });
    const invoked: string[] = [];
    const raw = await runIntent({ goal: 'pay twice' }, { planner: createRuleBasedPlanner([{ match: () => true, steps: twoPayments }]), tools: [pay], runRef: 'r1', presented: { ref: '0xm', wire: {} } as never,
      invoke: gate.invoke(async (_t, _a, ctx) => { invoked.push(ctx.step.id!); return {}; }, () => pay), ports: { mandateVerifier: gate.verifier(allow), receiptSink: gate.receiptSink() } });
    const r = gate.finish(raw);
    expect(invoked).toEqual(['s0']);
    expect(r.auditUnrecorded?.steps.map((x) => x.stepRef)).toEqual(['s0']);
  });
  it('NEGATIVE TWIN: no receipt failure ⇒ both acts run', async () => {
    const d = sqliteD1(); const gate = harnessAuditGate({ sink: chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT)), actor: 'h', runRef: 'r1', log: () => undefined });
    const invoked: string[] = [];
    await runIntent({ goal: 'pay twice' }, { planner: createRuleBasedPlanner([{ match: () => true, steps: twoPayments }]), tools: [pay], runRef: 'r1', presented: { ref: '0xm', wire: {} } as never,
      invoke: gate.invoke(async (_t, _a, ctx) => { invoked.push(ctx.step.id!); return {}; }, () => pay), ports: { mandateVerifier: gate.verifier(allow), receiptSink: gate.receiptSink() } });
    expect(invoked).toEqual(['s0', 's1']);
  });

  // (M6) the demo steward's valid signature, whose acceptance record fails ⇒ it does not count: parked, nothing added.
  const MAYA = '0x' + 'a'.repeat(40); const STEWARD = '0x' + '5'.repeat(40);
  const env = { ESTATE_STAGE: 'development', DEMO_APPROVAL_STEWARD: STEWARD, CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
  const tools: ToolSpec[] = [{ id: 'security.credential.add', description: 'add', capability: { id: 'security.credential.add', action: 'add' }, risk: 'high', selfAuthorized: true, inputSchema: { type: 'object', properties: { kind: {} } } }];
  async function turn(o: { approvals?: unknown[]; ledger: ReturnType<typeof createMemoryMandateUseLedger>; continues: boolean; failApprovalRecord: boolean }) {
    const d = sqliteD1(); const inner = chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT));
    const sink = { ...inner, write: async (e: { action: string }) => { if (o.failApprovalRecord && e.action === 'harness.approval.accept') throw new Error('D1 down'); return inner.write(e as never); } } as typeof inner;
    const gate = harnessAuditGate({ sink, actor: 'h', runRef: 'r1', log: () => undefined });
    const principalFacts = await principalFactsOver({ [MAYA]: { passkeys: 0, name: 'maya.me' } });
    const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }), principalFacts } as never;
    const a = harnessApprovals(deps, env, (o.approvals ?? []) as never, [], MAYA as never, [], async (role, approver, party) => role === 'steward' && party === MAYA && approver === STEWARD, undefined, MAYA);
    const added: string[] = [];
    const raw = await runIntent({ goal: 'add a passkey' }, {
      planner: createRuleBasedPlanner([{ match: () => true, steps: [{ id: 's0', toolId: 'security.credential.add', args: { kind: 'passkey' } }] }]), tools, runRef: 'r1', principal: MAYA,
      invoke: gate.invoke(async (_t, args) => { added.push(String(args.kind)); return {}; }, () => tools[0]),
      ports: { policyEvaluator: riskLadderPolicy({ discharge: { 'second-party-approval': { role: 'steward' } } }), approvalPort: a.port, approvalVerifier: gate.approvalVerifier(a.verifier), receiptSink: gate.receiptSink(), principalFacts, runRefs: runRefsFor(env, { mandateUses: o.ledger }, MAYA, o.continues) } as RunPorts,
    });
    return { r: gate.finish(raw), added };
  }
  it('(M6) a valid approval whose acceptance record fails does not count: the step does not run', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await turn({ ledger, continues: false, failApprovalRecord: false });
    const p = first.r.prompt as { digest: string };
    const second = await turn({ ledger, continues: true, failApprovalRecord: true, approvals: [{ approver: STEWARD, digest: p.digest, signature: '0x' + 'ee'.repeat(65) }] });
    expect(second.added).toEqual([]);
    expect(second.r.outcome).not.toBe('completed');
  });
  it('NEGATIVE TWIN: the same signature with its record stored runs the act once', async () => {
    const ledger = createMemoryMandateUseLedger();
    const first = await turn({ ledger, continues: false, failApprovalRecord: false });
    const p = first.r.prompt as { digest: string };
    const second = await turn({ ledger, continues: true, failApprovalRecord: false, approvals: [{ approver: STEWARD, digest: p.digest, signature: '0x' + 'ee'.repeat(65) }] });
    expect(second.r.outcome, second.r.error).toBe('completed');
    expect(second.added).toEqual(['passkey']);
  });
});
