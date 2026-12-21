// B6 / spec 450 M14 — the task rails, the interactions object, the A2A door and the Card Studio record their AUTHORITY
// acts in the REQUIRED chained store before they run; a message body never enters it. Every positive case runs over
// the real store (`AuditChainDO` + `AuditChainWriter` over SQLite in D1's shape); every one has a twin with the store
// down, in which nothing is done. (The talk-only Ask answering with the store down is pinned in
// `audit-h10-demo-personas.test.ts`, "answers the same with the store down".)
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { SkillHandler } from '@agenticprimitives/a2a';
import { chainedAuditSinkFor } from '../src/audit-chain.js';
import { handleInboxRespond } from '../src/inbox-skill.js';
import { handleDiscussionRespond } from '../src/discussion-skill.js';
import { executeEndeavorStep, WorkUnrecordedError } from '../src/endeavor-work-skill.js';
import { auditedIngress, interactionsOpClass, REQUIRED_INTERACTIONS_OPS, TELEMETRY_INTERACTIONS_OPS, READ_INTERACTIONS_OPS, TELEMETRY_INGRESS_SKILLS } from '../src/audit-classes.js';
import { recordedEffect } from '../src/required-audit.js';
import { harnessAuditGate } from '../src/harness-audit.js';
import { realChainEnv } from './helpers/audit-store.js';
import { InteractionsDO } from '../src/interactions-do.js';

const P = '0x2222222222222222222222222222222222222222';

const PERSON = '0x2222222222222222222222222222222222222222';
const BODY = 'PRIVATE-WORDS-7f3a: my reset code is 481516';
const quiet = () => {};

const rowsText = (rows: Record<string, unknown>[]) => JSON.stringify(rows);

describe('the five task rails record their post before it is made', () => {
  it('inbox: the reply is recorded (act.begin, receipt) and then posted; the body is not in the store', async () => {
    const c = await realChainEnv();
    const posts: string[] = [];
    const out = await handleInboxRespond({} as never, { principal: PERSON, conversationId: 'c1', senderCaip: 'eip155:1:0xabc', displayName: 'Alice' },
      { readConversation: async () => ({}), post: async (b) => { posts.push(b); return { messageId: 'm1' }; }, audit: { sink: chainedAuditSinkFor(c.env), actor: PERSON, correlationId: 'c1', log: quiet } });
    expect(out.posted).toBe(true);
    expect(posts).toHaveLength(1);
    expect(out.result.outcome).toBe('completed');
    const acts = c.actions();
    expect(acts).toContain('harness.act.begin');
    expect(acts.some((a) => a.startsWith('harness.step.'))).toBe(true);
    expect(rowsText(c.rows())).not.toContain(posts[0]!.slice(0, 20));
  });

  it('NEGATIVE TWIN — inbox with the store down: nothing is posted, the run says so in words', async () => {
    const c = await realChainEnv();
    c.d.down = true;
    const posts: string[] = [];
    const out = await handleInboxRespond({} as never, { principal: PERSON, conversationId: 'c1', senderCaip: 'eip155:1:0xabc', displayName: 'Alice' },
      { readConversation: async () => ({}), post: async (b) => { posts.push(b); return { messageId: 'm1' }; }, audit: { sink: chainedAuditSinkFor(c.env), actor: PERSON, correlationId: 'c1', log: quiet } });
    expect(posts).toHaveLength(0);
    expect(out.posted).toBe(false);
    expect(out.result.outcome).not.toBe('completed');
  });

  it('NEGATIVE TWIN — no store bound at all: refused the same way (never a weaker sink)', async () => {
    const posts: string[] = [];
    const out = await handleInboxRespond({} as never, { principal: PERSON, conversationId: 'c1', senderCaip: 'eip155:1:0xabc', displayName: 'Alice' },
      { readConversation: async () => ({}), post: async (b) => { posts.push(b); return {}; }, audit: { sink: null, actor: PERSON, correlationId: 'c1', log: quiet } });
    expect(posts).toHaveLength(0);
    expect(out.posted).toBe(false);
  });

  it('discussion: posted once with the store up; not posted with it down', async () => {
    for (const down of [false, true]) {
      const c = await realChainEnv();
      c.d.down = down;
      const posts: string[] = [];
      const out = await handleDiscussionRespond({} as never, { principal: PERSON, channelId: 'ch1', topicTitle: 'T', displayName: 'Org', triggerAuthor: 'bob', triggerBody: BODY },
        { readTopic: async () => ({}), post: async (b) => { posts.push(b); return { messageId: 'm' }; }, audit: { sink: chainedAuditSinkFor(c.env), actor: PERSON, correlationId: 'ch1', log: quiet } });
      expect(posts).toHaveLength(down ? 0 : 1);
      expect(out.posted).toBe(!down);
      if (!down) { expect(c.actions()).toContain('harness.act.begin'); expect(rowsText(c.rows())).not.toContain('PRIVATE-WORDS-7f3a'); }
    }
  });

  it('endeavor work: the deliverable is recorded; with the store down the step throws WorkUnrecordedError (no fallback text)', async () => {
    const input = (sink: ReturnType<typeof chainedAuditSinkFor>) => ({ principal: PERSON, endeavorId: 'e1', goal: 'g', stepKind: 'research', stepDescription: 'do it', audit: { sink, actor: PERSON, correlationId: 'e1:s1', log: quiet } });
    const up = await realChainEnv();
    const r = await executeEndeavorStep({} as never, input(chainedAuditSinkFor(up.env)) as never);
    expect(r.output.length).toBeGreaterThan(0);
    expect(up.actions()).toContain('harness.act.begin');
    const down = await realChainEnv();
    down.d.down = true;
    await expect(executeEndeavorStep({} as never, input(chainedAuditSinkFor(down.env)) as never)).rejects.toBeInstanceOf(WorkUnrecordedError);
  });

  it('every rail is wired through taskRailGate in the runtime (consult and archetype included)', () => {
    for (const f of ['inbox-skill', 'discussion-skill', 'consult-skill', 'archetype-skill', 'endeavor-work-skill']) {
      expect(readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8')).toMatch(/taskRailGate\('(inbox|discussion|consult|archetype|endeavor-work)'/);
    }
  });
});

describe('the interactions object: authority ops record before they run; telemetry and reads never wait on THIS object\'s store', () => {
  it('the tables are total over every op the object serves, and do not overlap', () => {
    const src = readFileSync(new URL('../src/interactions-do.ts', import.meta.url), 'utf8');
    // `op === '…'` comparisons, plus the prefix-dispatched ops that appear only as map keys (`'steward.entitlement.issue': …`).
    const ops = new Set([...src.matchAll(/op === '([a-zA-Z.]+)'/g), ...src.matchAll(/'(steward\.entitlement\.[a-zA-Z]+)'\s*:/g)].map((m) => m[1]!));
    expect(ops.has('steward.entitlement.issue')).toBe(true);
    const unclassified = [...ops].filter((o) => !(o in REQUIRED_INTERACTIONS_OPS) && !(o in TELEMETRY_INTERACTIONS_OPS) && !READ_INTERACTIONS_OPS.has(o));
    expect(unclassified).toEqual([]);
    for (const o of Object.keys(REQUIRED_INTERACTIONS_OPS)) { expect(o in TELEMETRY_INTERACTIONS_OPS).toBe(false); expect(READ_INTERACTIONS_OPS.has(o)).toBe(false); }
    for (const o of Object.keys(TELEMETRY_INTERACTIONS_OPS)) expect(READ_INTERACTIONS_OPS.has(o)).toBe(false);
  });

  it('an op nobody classified is AUTHORITY (fail safe)', () => {
    expect(interactionsOpClass('grant')).toBe('authority');
    expect(interactionsOpClass('messaging.send')).toBe('telemetry');
    expect(interactionsOpClass('status')).toBe('read');
    expect(interactionsOpClass('some.new.op')).toBe('authority');
  });

  it('grant revocations, wires, roles, memberships and pairings are authority; a message is not', () => {
    for (const o of ['readgrant.revoke', 'signing.wireClear', 'org.setMemberRole', 'org.endMembership', 'runtime.pairing.complete', 'runtime.standing.put']) expect(interactionsOpClass(o)).toBe('authority');
    for (const o of ['messaging.send', 'channels.post', 'dm.body.put']) expect(interactionsOpClass(o)).toBe('telemetry');
  });

  it('review B2/F3/F4: creating a topic (it can admit readers), entitlement issue/revoke/group and storing relationship wires are authority; listing entitlements is a read', () => {
    for (const o of ['channels.create', 'steward.entitlement.issue', 'steward.entitlement.revoke', 'steward.entitlement.group', 'relationships.merge']) expect(interactionsOpClass(o)).toBe('authority');
    expect(interactionsOpClass('steward.entitlement.list')).toBe('read');
  });
});

describe('review F7 — the checkpoint is IN InteractionsDO.fetch (a bypass goes red here)', () => {
  const make = async (down: boolean) => {
    const c = await realChainEnv(); c.d.down = down;
    const storage = { async get() { return undefined; }, async put() {}, async delete() {}, async list() { return new Map(); } };
    const dobj = new InteractionsDO({ id: { name: P }, storage, waitUntil() {} } as unknown as DurableObjectState,
      { ...c.env, RPC_URL: 'https://rpc.example.test', CHAIN_ID: '84532' } as unknown as ConstructorParameters<typeof InteractionsDO>[1],
      { async erc1271() { return false; }, async isRevoked() { return false; }, async isCustodian() { return false; } });
    const call = (op: string) => dobj.fetch(new Request(`https://do.test/interactions/${P}/${op}`, { method: 'POST', body: JSON.stringify({ members: ['0x' + '5'.repeat(40)], title: 't' }) }));
    return { c, call };
  };
  for (const op of ['grant', 'channels.create', 'steward.entitlement.issue']) {
    it(`${op}: store down ⇒ 503 audit-unrecorded before the op is even judged`, async () => {
      const { call } = await make(true);
      const r = await call(op);
      expect(r.status).toBe(503);
      expect(((await r.json()) as { code?: string }).code).toBe('audit-unrecorded');
    });
    it(`${op}: store up ⇒ interactions.op.begin is written first, whatever the op then answers`, async () => {
      const { c, call } = await make(false);
      const r = await call(op);
      expect(((await r.json()) as { code?: string }).code).not.toBe('audit-unrecorded');
      expect(c.actions()[0]).toBe('interactions.op.begin');
      expect(c.actions()).toHaveLength(2);
    });
  }
  it('a telemetry op (messaging.send) and a read (status) never touch the store', async () => {
    const { c, call } = await make(true);
    for (const op of ['messaging.send', 'status']) expect(((await (await call(op)).json()) as { code?: string }).code).not.toBe('audit-unrecorded');
    expect(c.actions()).toEqual([]);
  });
});

describe('recordedEffect — the contract outside the loop', () => {
  it('begin not stored ⇒ the effect does not run', async () => {
    const c = await realChainEnv(); c.d.down = true;
    const effect = vi.fn(async () => 1);
    const r = await recordedEffect({ sink: chainedAuditSinkFor(c.env), kind: 'interactions.op', actor: { type: 'service', id: PERSON }, subject: { type: 'interactions-op', id: 'x' }, log: quiet }, effect, () => ({ outcome: 'success' }));
    expect(r.performed).toBe(false);
    expect(effect).not.toHaveBeenCalled();
  });

  it('begin stored, outcome not ⇒ performed, effect-uncertain, loud', async () => {
    const c = await realChainEnv();
    const lines: string[] = [];
    const r = await recordedEffect({ sink: chainedAuditSinkFor(c.env), kind: 'interactions.op', actor: { type: 'service', id: PERSON }, subject: { type: 'interactions-op', id: 'x' }, log: (l) => lines.push(l) },
      async () => { c.d.down = true; return 1; }, () => ({ outcome: 'success' }));
    expect(r.performed).toBe(true);
    expect(r.performed && r.auditUnrecorded?.ending).toBe('effect-uncertain');
    expect(lines.join('\n')).toMatch(/outcome-unrecorded/);
  });

  it('begin + done are chained rows', async () => {
    const c = await realChainEnv();
    await recordedEffect({ sink: chainedAuditSinkFor(c.env), kind: 'studio.act', actor: { type: 'service', id: PERSON }, subject: { type: 'agent-card', id: 'card' }, log: quiet }, async () => 1, () => ({ outcome: 'success' }));
    expect(c.actions()).toEqual(['studio.act.begin', 'studio.act.done']);
  });
});

describe('the A2A door records the admission before the skill runs', () => {
  const dm = '0x3333333333333333333333333333333333333333';
  const ctx = { taskId: `0x${'1'.repeat(64)}`, principal: PERSON, sender: '0x4444444444444444444444444444444444444444', input: { bodyText: BODY }, delegation: { delegator: PERSON, delegate: '0x4444444444444444444444444444444444444444', authority: `0x${'f'.repeat(64)}`, caveats: [], salt: 1n, signature: '0xsig-SECRET-MARKER' } } as never;

  it('records a2a.ingress.begin/done with the delegation by digest; never the input or the signature', async () => {
    const c = await realChainEnv();
    const handle = vi.fn(async () => ({ state: 'completed' as const }));
    const [h] = auditedIngress([{ skill: 'messaging.deliver', handle } as unknown as SkillHandler], { sink: () => chainedAuditSinkFor(c.env), agentSA: PERSON, chainId: 34348, delegationManager: dm as never, log: quiet });
    expect((await h!.handle(ctx)).state).toBe('completed');
    expect(handle).toHaveBeenCalledOnce();
    expect(c.actions()).toEqual(['a2a.ingress.begin', 'a2a.ingress.done']);
    const t = rowsText(c.rows());
    expect(t).not.toContain('PRIVATE-WORDS-7f3a');
    expect(t).not.toContain('SECRET-MARKER');
  });

  it('spec 450 M13/M16 — the admission event\'s posture carries the door\'s act observations, flattened', async () => {
    const c = await realChainEnv();
    const obs = [{ kind: 'revocation', block: '1329', derivation: 'chain', custodyEpoch: '0' }, { kind: 'signature', block: '1329', derivation: 'chain', custodyEpoch: '0' }];
    const [h] = auditedIngress([{ skill: 'messaging.deliver', handle: async () => ({ state: 'completed' as const }) } as unknown as SkillHandler], { sink: () => chainedAuditSinkFor(c.env), agentSA: PERSON, chainId: 34348, delegationManager: dm as never, log: quiet, observationsOf: (x) => (x === ctx ? obs : undefined) });
    await h!.handle(ctx);
    const begin = rowsText(c.rows().filter((r) => r.action === 'a2a.ingress.begin'));
    expect(begin).toContain('o1.kind');
    expect(begin).toContain('1329');
  });

  it('NEGATIVE TWIN — store down: the skill never runs; the task fails in words', async () => {
    const c = await realChainEnv(); c.d.down = true;
    const handle = vi.fn(async () => ({ state: 'completed' as const }));
    const [h] = auditedIngress([{ skill: 'messaging.deliver', handle } as unknown as SkillHandler], { sink: () => chainedAuditSinkFor(c.env), agentSA: PERSON, chainId: 34348, delegationManager: dm as never, log: quiet });
    const r = await h!.handle(ctx);
    expect(r.state).toBe('failed');
    expect(handle).not.toHaveBeenCalled();
  });

  it('control flow (AuthRequired) is rethrown and recorded as a suspension, not an error', async () => {
    const c = await realChainEnv();
    const [h] = auditedIngress([{ skill: 'x', handle: async () => { throw Object.assign(new Error('auth'), { name: 'AuthRequired' }); } } as unknown as SkillHandler], { sink: () => chainedAuditSinkFor(c.env), agentSA: PERSON, chainId: 34348, delegationManager: dm as never, log: quiet });
    await expect(h!.handle(ctx)).rejects.toThrow('auth');
    expect(c.actions()).toEqual(['a2a.ingress.begin', 'a2a.ingress.done']);
  });

  it('echo is telemetry: it answers with the store down', async () => {
    expect(Object.keys(TELEMETRY_INGRESS_SKILLS)).toEqual(['echo']);
    const c = await realChainEnv(); c.d.down = true;
    const [h] = auditedIngress([{ skill: 'echo', handle: async () => ({ state: 'completed' as const }) } as unknown as SkillHandler], { sink: () => chainedAuditSinkFor(c.env), agentSA: PERSON, chainId: 34348, delegationManager: dm as never, log: quiet });
    expect((await h!.handle(ctx)).state).toBe('completed');
  });
});

describe('remediation events (spec 450 §9.1)', () => {
  it('a mandate refused for revocation writes harness.remediation.revocation-observed', async () => {
    const c = await realChainEnv();
    const gate = harnessAuditGate({ sink: chainedAuditSinkFor(c.env), actor: PERSON, runRef: 'r1', log: quiet });
    const verifier = gate.verifier({ async verify() { return { decision: 'deny', reasons: [{ code: 'revoked', message: 'delegation revoked on chain' }], evidence: { mandateRef: '0xm', intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, observations: [] } } as never; } });
    await verifier.verify({ step: { stepRef: 's0', runRef: 'r1', tool: { id: 'pay' }, risk: 'medium' }, afterApproval: false } as never);
    expect(c.actions()).toEqual(['harness.mandate.reject', 'harness.remediation.revocation-observed']);
    expect(c.actions()).toContain('harness.remediation.revocation-observed');
  });
});

describe('remediation: twin', () => {
  it('a deny that names no revocation writes no remediation event', async () => {
    const c = await realChainEnv();
    const gate = harnessAuditGate({ sink: chainedAuditSinkFor(c.env), actor: PERSON, runRef: 'r1', log: quiet });
    await gate.verifier({ async verify() { return { decision: 'deny', reasons: [{ code: 'scope', message: 'not in scope' }], evidence: { mandateRef: '0xm', intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0, observations: [] } } as never; } })
      .verify({ step: { stepRef: 's0', runRef: 'r1', tool: { id: 'pay' }, risk: 'medium' }, afterApproval: false } as never);
    expect(c.actions()).toEqual(['harness.mandate.reject']);
  });
});
