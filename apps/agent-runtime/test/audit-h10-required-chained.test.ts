// aims-w2 H10 / audit 2026-12-02 H-6 (runtime half): the runtime's authority events are REQUIRED and HASH-CHAINED.
// Real: orchestration's loop (`runIntent`), the runtime's gate (`harness-audit.ts`), the chain writer and its sink
// (`audit-chain.ts`, the code `AuditChainDO` runs), the PII guardrail, `verifyAuditChain`, chain-state's observation cache
// (the posture's source). Stored over a real SQLite in D1's shape, the table created by the code under test.
// Stand-ins: the mandate verifier's verdict (its own tests judge it) and the tool's effect (a counter).
import { describe, it, expect } from 'vitest';
import { runIntent, createRuleBasedPlanner, type ToolSpec, type MandateVerifier, type RunResult } from '@agenticprimitives/orchestration';
import { verifyAuditChain, GENESIS_HASH } from '@agenticprimitives/audit';
import { AuditChainWriter, ChainAnchorError, chainedAuditSinkOver, rowToEvent, verifyRetainedChain, RUNTIME_AUDIT_COLUMNS } from '../src/audit-chain.js';
import { harnessAuditGate, AUDIT_UNRECORDED_WORDS, AUDIT_UNBOUND_WORDS, type AuditUnrecordedV1 } from '../src/harness-audit.js';
import { sqliteD1, memoryHeadStore, type SqliteD1 } from './helpers/audit-store.js';
import { observedActReads } from './helpers/observed-chain.js';

const UNIT = 'runtime:test';
const HARNESS = '0x00000000000000000000000000000000000000d1';
const PERSON = '0x00000000000000000000000000000000000000a1';
const PAYEE = '0x00000000000000000000000000000000000000f1';

const pay: ToolSpec = { id: 'treasury.payment.execute', description: 'pay', capability: { id: 'treasury.payment.execute', action: 'execute', resourceArg: 'payee', authorityArg: 'payer' }, risk: 'medium', inputSchema: { type: 'object', properties: { payer: {}, payee: {}, usdc: {} } } };
const read: ToolSpec = { id: 'treasury.balance.read', description: 'read the balance', inputSchema: { type: 'object', properties: {} } };
const tools = [pay, read];

// A real observation from the estate's act reads (the posture's source).
async function realObservation() {
  const acts = observedActReads({ isValidSig: () => true });
  return (await acts.verifySignature({ signer: PERSON as never, digest: `0x${'ab'.repeat(32)}` as never, signature: `0x${'11'.repeat(65)}` as never })).observation;
}
const allow = (observations: unknown[] = []): MandateVerifier => ({ async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: '0xm', intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, observations } } as never; } });

function store(): { d: SqliteD1; heads: ReturnType<typeof memoryHeadStore>; writer: AuditChainWriter } {
  const d = sqliteD1(); const heads = memoryHeadStore();
  return { d, heads, writer: new AuditChainWriter(d.db as never, heads, UNIT) };
}
const rows = (d: SqliteD1) => d.sqlite.prepare('SELECT * FROM audit_events ORDER BY chain_seq').all() as Record<string, unknown>[];

async function run(o: { writer: AuditChainWriter | null; steps: Array<{ id: string; toolId: string; args: Record<string, unknown> }>; decide?: MandateVerifier; onInvoke?: (toolId: string) => void }) {
  const invoked: string[] = [];
  const gate = harnessAuditGate({ sink: o.writer ? chainedAuditSinkOver(o.writer) : null, actor: HARNESS, runRef: 'r1', via: null, log: () => undefined });
  const raw = await runIntent({ goal: 'pay' }, {
    planner: createRuleBasedPlanner([{ match: () => true, steps: o.steps }]), tools, runRef: 'r1',
    presented: { ref: '0xm', wire: {} } as never,
    invoke: gate.invoke(async (toolId) => { invoked.push(toolId); o.onInvoke?.(toolId); return toolId === read.id ? { balance: '12.00' } : { paid: true }; }, (id) => tools.find((t) => t.id === id)),
    ports: { mandateVerifier: gate.verifier(o.decide ?? allow()), receiptSink: gate.receiptSink() },
  });
  return { r: gate.finish(raw) as RunResult & { auditUnrecorded?: AuditUnrecordedV1 }, invoked };
}
const payStep = { id: 's0', toolId: pay.id, args: { payer: PERSON, payee: PAYEE, usdc: '5' } };
const readStep = { id: 'r0', toolId: read.id, args: {} };

describe('an act is recorded before it runs, or it does not run', () => {
  it('the audit store is down ⇒ the act is DENIED in words and nothing is invoked', async () => {
    const s = store(); s.d.down = true;
    const { r, invoked } = await run({ writer: s.writer, steps: [payStep] });
    expect(invoked).toEqual([]);
    expect(r.outcome).toBe('denied');
    expect(r.error).toBe(AUDIT_UNRECORDED_WORDS);
    expect(r.error).toMatch(/nothing was done/);
  });
  it('NEGATIVE TWIN: a healthy store ⇒ the act runs once, and its decision, its begin and its receipt are stored as one chain', async () => {
    const s = store();
    const { r, invoked } = await run({ writer: s.writer, steps: [payStep] });
    expect(r.outcome, r.error).toBe('completed');
    expect(invoked).toEqual([pay.id]);
    expect(r.auditUnrecorded).toBeUndefined();
    const stored = rows(s.d);
    expect(stored.map((x) => x.action)).toEqual(['harness.mandate.accept', 'harness.act.begin', 'harness.step.executed']);
    expect(stored.map((x) => x.chain_seq)).toEqual([0, 1, 2]);
    expect((await verifyAuditChain(stored.map(rowToEvent), { startPrevHash: GENESIS_HASH })).status).not.toBe('broken');
  });
  it('no store bound at all ⇒ every act refused, saying so — never a weaker sink', async () => {
    const { r, invoked } = await run({ writer: null, steps: [payStep] });
    expect(invoked).toEqual([]);
    expect(r.outcome).toBe('denied');
    expect(r.error).toBe(AUDIT_UNBOUND_WORDS);
  });
  it('the decision is stored but the act\'s begin is not ⇒ NotPerformed: denied, nothing invoked', async () => {
    const s = store();
    // The store fails between the decision and the act: the decision row lands, the begin row does not.
    const inner = chainedAuditSinkOver(s.writer);
    let writes = 0;
    const flaky = { ...inner, write: async (e: never) => { if (++writes === 2) throw new Error('D1 down (simulated)'); return inner.write(e); } } as typeof inner;
    const gate = harnessAuditGate({ sink: flaky, actor: HARNESS, runRef: 'r1', log: () => undefined });
    const invoked: string[] = [];
    const raw = await runIntent({ goal: 'pay' }, {
      planner: createRuleBasedPlanner([{ match: () => true, steps: [payStep] }]), tools, runRef: 'r1', presented: { ref: '0xm', wire: {} } as never,
      invoke: gate.invoke(async (t) => { invoked.push(t); return {}; }, (id) => tools.find((t) => t.id === id)),
      ports: { mandateVerifier: gate.verifier(allow()), receiptSink: gate.receiptSink() },
    });
    const r = gate.finish(raw);
    expect(invoked).toEqual([]);
    expect(r.outcome).toBe('denied');
    expect(r.error).toMatch(/audit-unrecorded/);
  });
});

describe('a mandate decision is recorded, or its allow does not stand', () => {
  const req = { step: { runRef: 'r1', stepRef: 's0', tool: pay, risk: 'medium', capability: { id: pay.id } }, presented: { ref: '0xm' }, afterApproval: false } as never;
  it('an allow whose record cannot be written becomes a deny, code audit-unrecorded', async () => {
    const s = store(); s.d.down = true;
    const gate = harnessAuditGate({ sink: chainedAuditSinkOver(s.writer), actor: HARNESS, runRef: 'r1', log: () => undefined });
    const d = await gate.verifier(allow()).verify(req);
    expect(d.decision).toBe('deny');
    expect(d.decision === 'deny' && d.reasons[0]!.code).toBe('audit-unrecorded');
    expect(gate.refused).toBe(true);
  });
  it('NEGATIVE TWIN: recorded ⇒ the allow stands, unchanged', async () => {
    const s = store();
    const gate = harnessAuditGate({ sink: chainedAuditSinkOver(s.writer), actor: HARNESS, runRef: 'r1', log: () => undefined });
    expect((await gate.verifier(allow()).verify(req)).decision).toBe('allow');
    expect(rows(s.d).map((x) => x.action)).toEqual(['harness.mandate.accept']);
  });
});

describe('the receipt of an act that ran cannot be stored ⇒ effect-uncertain, loud, never retried', () => {
  it('the store fails AFTER the effect: the run is not "denied", not plain "done", carries auditUnrecorded, and no later act runs', async () => {
    const s = store();
    const { r, invoked } = await run({ writer: s.writer, steps: [payStep, { ...payStep, id: 's1' }], onInvoke: () => { s.d.failInserts = true; } });
    // The first payment ran (its effect exists). Its receipt could not be written; the second payment never ran.
    expect(invoked).toEqual([pay.id]);
    expect(r.auditUnrecorded?.ending).toBe('effect-uncertain');
    expect(r.auditUnrecorded?.steps.map((x) => x.stepRef)).toEqual(['s0']);
    expect(r.outcome).not.toBe('failed'); // a caller retries a failure; this must not be retried
    const rc = r.receipts.find((x) => x.stepRef === 's0' && x.status === 'executed')!;
    expect(rc.effects?.some((e) => e.produces === 'audit.record' && e.ok === false)).toBe(true);
  });
  it('NEGATIVE TWIN: the receipt is stored ⇒ no auditUnrecorded, no audit.record effect, both payments run', async () => {
    const s = store();
    const { r, invoked } = await run({ writer: s.writer, steps: [payStep, { ...payStep, id: 's1' }] });
    expect(invoked).toEqual([pay.id, pay.id]);
    expect(r.auditUnrecorded).toBeUndefined();
    expect(r.receipts.some((x) => x.effects?.some((e) => e.produces === 'audit.record'))).toBe(false);
  });
});

describe('an Ask that only talks answers with the audit store down', () => {
  it('a plain read runs and completes with the store unreachable — nothing is written, nothing is refused', async () => {
    const s = store(); s.d.down = true;
    const { r, invoked } = await run({ writer: s.writer, steps: [readStep] });
    expect(r.outcome, r.error).toBe('completed');
    expect(invoked).toEqual([read.id]);
  });
  it('…and with no store bound at all', async () => {
    const { r } = await run({ writer: null, steps: [readStep] });
    expect(r.outcome, r.error).toBe('completed');
  });
  it('NEGATIVE TWIN: the same run with an ACT in it is refused when the store is down — the read before it still ran', async () => {
    const s = store(); s.d.down = true;
    const { r, invoked } = await run({ writer: s.writer, steps: [readStep, payStep] });
    expect(invoked).toEqual([read.id]);
    expect(r.outcome).toBe('denied');
  });
});

describe('every decision event carries posture', () => {
  it('the mandate decision and the act\'s receipt carry the chain reads the decision rested on (observationAuditFields)', async () => {
    const s = store(); const obs = await realObservation();
    await run({ writer: s.writer, steps: [payStep], decide: allow([obs]) });
    const stored = rows(s.d);
    const decision = JSON.parse(String(stored.find((x) => x.action === 'harness.mandate.accept')!.posture_json));
    expect(decision.basis).toBe('mandate');
    expect(decision.observations).toBe(1);
    expect(decision['o0.kind']).toBe(obs.kind);
    expect(decision['o0.chainId']).toBe(obs.chainId);
    const receipt = JSON.parse(String(stored.find((x) => x.action === 'harness.step.executed')!.posture_json));
    expect(receipt.observations).toBe(1);
    for (const x of stored) expect(x.posture_json, String(x.action)).not.toBeNull();
  });
  it('NEGATIVE TWIN: editing a stored row\'s posture breaks the chain', async () => {
    const s = store(); const obs = await realObservation();
    await run({ writer: s.writer, steps: [payStep], decide: allow([obs]) });
    const head = s.heads.peek()!;
    expect((await verifyRetainedChain(s.d.db as never, UNIT, null, head)).status).toBe('authenticated');
    s.d.sqlite.prepare(`UPDATE audit_events SET posture_json = replace(posture_json, '"observations":1', '"observations":0') WHERE chain_seq = 0`).run();
    const v = await verifyRetainedChain(s.d.db as never, UNIT, null, head);
    expect(v.status).toBe('broken');
  });
});

describe('the chain does not fork', () => {
  it('one writer: 40 concurrent appends are 40 consecutive seqs that verify, authenticated by the anchored head', async () => {
    const s = store();
    await Promise.all(Array.from({ length: 40 }, (_, i) => chainedAuditSinkOver(s.writer).write({ id: `e${i}`, timestamp: new Date().toISOString(), action: 'harness.act.begin', outcome: 'success', posture: { i } })));
    const stored = rows(s.d);
    expect(stored.map((x) => x.chain_seq)).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect((await verifyRetainedChain(s.d.db as never, UNIT, null, s.heads.peek()!)).status).toBe('authenticated');
  });
  it('TWO writers on one chain (a deploy overlap of two objects): every event is stored once, on ONE chain that verifies', async () => {
    const d = sqliteD1(); const a = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT); const b = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).append({ id: `e${i}`, timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })));
    const stored = rows(d);
    // A seq is never stored twice; whatever was acknowledged is in the table; the table is one unbroken chain.
    expect(new Set(stored.map((x) => x.chain_seq)).size).toBe(stored.length);
    expect(stored.length).toBe(results.filter((x) => x.status === 'fulfilled').length);
    expect((await verifyAuditChain(stored.map(rowToEvent), { startPrevHash: GENESIS_HASH })).status).not.toBe('broken');
  });
  it('NEGATIVE TWIN: without the UNIQUE(chain_unit, chain_seq) index, the same two writers DO fork (the index is what holds)', async () => {
    const d = sqliteD1(); const a = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT); const b = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT);
    await a.append({ id: 'warm', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' });
    await b.currentHead(); // b loads the same head as a (and has ensured its table, so nothing re-creates the index)
    d.sqlite.exec('DROP INDEX idx_audit_events_chain');
    await Promise.all([a.append({ id: 'a1', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' }), b.append({ id: 'b1', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })]);
    const seqs = rows(d).map((x) => x.chain_seq);
    expect(seqs).toEqual([0, 1, 1]); // two successors of seq 0: a fork
  });
  it('a removed newest row (truncation) is detected on the next load: the writer refuses to continue the chain', async () => {
    const s = store();
    for (let i = 0; i < 3; i++) await s.writer.append({ id: `e${i}`, timestamp: new Date().toISOString(), action: 'x', outcome: 'success' });
    s.d.sqlite.prepare('DELETE FROM audit_events WHERE chain_seq = 2').run();
    const fresh = new AuditChainWriter(s.d.db as never, s.heads, UNIT); // the object woke up again
    await expect(fresh.append({ id: 'e3', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).rejects.toBeInstanceOf(ChainAnchorError);
  });
  it('NEGATIVE TWIN: a row stored past the anchor (the object stopped between insert and anchor) is adopted, not refused', async () => {
    const s = store();
    for (let i = 0; i < 2; i++) await s.writer.append({ id: `e${i}`, timestamp: new Date().toISOString(), action: 'x', outcome: 'success' });
    const behind = rows(s.d)[0]!; s.heads.set({ seq: 0, entryHash: String(behind.chain_entry_hash), timestamp: String(behind.timestamp) });
    const fresh = new AuditChainWriter(s.d.db as never, s.heads, UNIT);
    await expect(fresh.append({ id: 'e2', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).resolves.toMatchObject({ seq: 2 });
  });
  it('timestamps never decrease along the chain (a clock that steps back is clamped to the head)', async () => {
    const d = sqliteD1(); let t = Date.parse('2026-12-03T10:00:00Z');
    const w = new AuditChainWriter(d.db as never, memoryHeadStore(), UNIT, () => t);
    await w.append({ id: 'a', timestamp: '', action: 'x', outcome: 'success' }); t -= 60_000;
    await w.append({ id: 'b', timestamp: '', action: 'x', outcome: 'success' });
    const ts = rows(d).map((x) => String(x.timestamp));
    expect(ts[1]! >= ts[0]!).toBe(true);
    expect(RUNTIME_AUDIT_COLUMNS[0]).toBe('rowid');
  });
});
