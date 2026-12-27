// A RUN IS STORED BEFORE IT ACTS, ON EVERY PATH THAT ACTS (`src/run-turn.ts`; durable resume is PREVIEW). Driven through the
// Worker's own code: the routes (`app.fetch`), the trigger runner, the durable attempt, real `A2aTaskDO` objects over storage
// that outlives them, the real loop, verifier and use ledger. Stand-ins: the chain reads, the planner (a scripted plan) and
// the two outside effects (the messenger, asking a member), which count what was done, and who is an organization's steward.
//
// "The process dies" is an effect that happens and never answers: the turn stops there for good, exactly as a killed isolate
// leaves it. The objects are then built again over the same storage, and the row's clock is moved back past the window in
// which a run in flight is taken to be still working.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROOT_AUTHORITY, buildDigestBindingCaveat, capabilityHandler, registerDefaultSubsetHandlers, type EnforcerAddresses } from '@agenticprimitives/delegation';
import { handoff, handoffMessage } from '@agenticprimitives/a2a';
import type { HarnessDeps } from '../src/harness-run.js';

process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32); process.env.CSRF_SECRET ??= 'cd'.repeat(32);
const w = vi.hoisted(() => ({ deps: {} as Record<string, unknown>, plan: null as unknown, consult: null as null | (() => Promise<unknown>), steward: null as string | null }));
vi.mock('../src/member-consult.js', async (original) => ({ ...await original<object>(), memberConsultInvoker: () => () => w.consult!() }));
vi.mock('../src/host-context.js', async (original) => ({ ...await original<object>(), resolveAgentByLabel: async (label: string, _env: unknown, publicOrigin: string) => ({ label, agent: `0x${'5e'.repeat(20)}`, name: `${label}.svc`, publicOrigin }) }));
vi.mock('../src/stands-for.js', async (original) => {
  const real = await original<typeof import('../src/stands-for.js')>();
  return { ...real, mayActFor: async (deps: never, actor: { sa: string }, account: string) => (w.steward && actor.sa.toLowerCase() === w.steward ? { ok: true, by: 'steward', because: 'a verified steward' } : real.mayActFor(deps, actor as never, account)) };
});
vi.mock('../src/harness-run.js', async (original) => {
  const real = await original<typeof import('../src/harness-run.js')>();
  const run = (f: typeof real.runUnderMandateBilled) => (env: never, deps: object, input: { plan?: unknown }) =>
    f(env, { ...deps, ...w.deps } as never, { ...input, ...(input.plan || !w.plan ? {} : { plan: w.plan }) } as never);
  return { ...real, runUnderMandate: run(real.runUnderMandate as never), runUnderMandateBilled: run(real.runUnderMandateBilled) };
});
const { default: app, runUnattendedAsk } = await import('../src/index.js');
const { HarnessApprovalWorkflow } = await import('../src/harness-workflow.js');
const { A2aTaskDO } = await import('../src/a2a-task-do.js');
const { harnessEnforcers } = await import('../src/harness-run.js');
const { markInWorker } = await import('../src/internal-marker.js');
const { observedActReads } = await import('./helpers/observed-chain.js');
const { TAKE_OVER_AFTER_MS } = await import('../src/run-turn.js');
registerDefaultSubsetHandlers();

const ISS = 'https://home.example.test', AUD = 'demo-sso', CHAIN = 34348, MARKER = 'marker-for-tests-0123456789abcdef';
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const PERSON = `0x${'c3'.repeat(20)}`, ORG = `0x${'0b'.repeat(20)}`, ALICE = addr(0xcc), HARNESS = addr(0xdd);
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let jwks: unknown, signer: CryptoKey, session = '';
const realFetch = globalThis.fetch;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }] };
  signer = kp.privateKey;
  const enc = new TextEncoder(), now = Math.floor(Date.now() / 1000), part = (x: unknown) => b64url(enc.encode(JSON.stringify(x)));
  const si = `${part({ alg: 'ES256', kid: 'k1', typ: 'agent-session+jwt' })}.${part({ iss: ISS, aud: AUD, sub: `eip155:${CHAIN}:${PERSON}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: 'test', assurance: 'onchain-confirmed' } })}`;
  session = `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
});
beforeEach(() => { globalThis.fetch = (async (u: RequestInfo | URL) => (String(u instanceof Request ? u.url : u).includes('jwks') ? new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 503 }))) as typeof fetch; });
afterEach(() => { globalThis.fetch = realFetch; w.deps = {}; w.plan = null; w.consult = null; w.steward = null; vi.restoreAllMocks(); });

type Row = { runRef: string; message: string; asker: string; inFlight?: true; updatedAt: number; generation?: number; executed?: { interrupted?: true }; awaiting?: { kind: string } };
/** One estate: the task objects' storage, which outlives the objects, and every store call that was made. */
function estate(chain: { sigOk: boolean } = { sigOk: true }) {
  const disks = new Map<string, Map<string, unknown>>();
  let objects = new Map<string, InstanceType<typeof A2aTaskDO>>();
  const calls: string[] = [];
  const workflow = { events: [] as unknown[], params: null as unknown, status: 'waiting' };
  const env = {
    RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), A2A_INTERNAL_MARKER: MARKER, A2A_CUSTODY_BRIDGE_SECRET: MARKER, DEMO_SSO_AUD: AUD, DEMO_SSO_ISS: ISS, HOME_ISS: ISS, BROKER_ISS: ISS,
    BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_JWKS_URL: `${ISS}/jwks`, ALLOWED_ORIGINS: ISS, HARNESS_AGENT_SA: HARNESS,
    DELEGATION_MANAGER: addr(0xd00), UNIVERSAL_SIGNATURE_VALIDATOR: addr(0xd01), DIGEST_BINDING_ENFORCER: addr(0xe01), TIMESTAMP_ENFORCER: addr(0xe02),
    ALLOWED_TARGETS_ENFORCER: addr(0xe03), ALLOWED_METHODS_ENFORCER: addr(0xe04), VALUE_ENFORCER: addr(0xe05), PAYMENT_ENFORCER: addr(0xe06),
    HARNESS_WORKFLOW: {
      create: async (o: { params: unknown }) => { workflow.params = o.params; },
      get: async () => ({ status: async () => ({ status: workflow.status }), sendEvent: async (e: unknown) => { workflow.events.push(e); }, terminate: async () => { workflow.status = 'terminated'; } }),
    },
  } as Record<string, unknown>;
  const reads = observedActReads({ isValidSig: () => chain.sigOk }, { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: addr(0xd00) as never, UNIVERSAL_SIGNATURE_VALIDATOR: addr(0xd01) as never });
  const objectFor = (name: string) => {
    if (!objects.has(name)) {
      const m = disks.get(name) ?? new Map<string, unknown>(); disks.set(name, m);
      const storage = {
        async get(k: string) { return structuredClone(m.get(k)); }, async put(k: string, v: unknown) { m.set(k, structuredClone(v)); },
        async delete(k: string | string[]) { for (const x of [k].flat()) m.delete(x); return true; },
        async list(o?: { prefix?: string }) { return new Map([...m].filter(([k]) => k.startsWith(o?.prefix ?? '')).map(([k, v]) => [k, structuredClone(v)])); },
        async getAlarm() { return null; }, async setAlarm() { /* none fires here */ }, async deleteAlarm() { /* none */ },
      };
      objects.set(name, new A2aTaskDO({ storage, blockConcurrencyWhile: (f: () => Promise<unknown>) => f() } as never, env as never, { authorityReads: reads }));
    }
    return objects.get(name)!;
  };
  env.A2A_TASKS = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: (q: Request) => { calls.push(new URL(q.url).pathname.split('/').pop()!); return objectFor(id).fetch(q); } }) };
  const rows = (agent: string): Row[] => [...(disks.get(agent) ?? new Map())].filter(([k]) => String(k).startsWith('harness:run:')).map(([, v]) => v as Row);
  return {
    env, calls, workflow, reads, rows,
    /** The process is gone; only the storage is left, and time has passed. */
    restart() {
      objects = new Map();
      for (const m of disks.values()) for (const [k, v] of m) if (k.startsWith('harness:run:')) m.set(k, { ...(v as Row), updatedAt: (v as Row).updatedAt - TAKE_OVER_AFTER_MS - 1_000 });
    },
  };
}
type Estate = ReturnType<typeof estate>;
const post = async (e: Estate, path: string, body: Record<string, unknown>) => {
  const waits: Promise<unknown>[] = [];
  const csrf = ((await (await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ISS } }), e.env as never)).json()) as { token: string }).token;
  const r = await app.fetch(markInWorker(new Request(`https://a2a.example.test/harness/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ISS, 'x-csrf-token': csrf, 'x-ap-internal': MARKER }, body: JSON.stringify({ session, addressee: PERSON, ...body }) })), e.env as never, { waitUntil: (p: Promise<unknown>) => { waits.push(p.catch(() => undefined)); }, passThroughOnException() { /* unused */ } } as never);
  const out = { status: r.status, body: (await r.json()) as Record<string, any> };
  await Promise.all(waits);
  return out;
};

/** The world outside: a messenger, and a member who is asked. `dies` ⇒ the next effect happens and never answers. */
function world(e: Estate) {
  const did = { sent: 0, asked: 0 }; const at = { dies: false };
  const died: { now?: () => void } = {};
  const lastWords = () => new Promise<never>(() => { died.now?.(); });
  w.deps = {
    decisionAudit: { write: async () => ({ stored: true as const }) }, authorityReads: e.reads,
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isRevoked' ? false : true), agentTypeOf: async () => 'person', nameOf: async () => null, resolveName: async () => null,
    readSubjectRecord: async () => null, readRecords: async () => ({}),
    lookupOperation: undefined, // the messenger cannot say whether it sent: only the ledger and she can
    writeSubjectRecord: async () => ({ ok: true }), audit: { write: async () => undefined },
    sendDirectMessage: async () => { did.sent++; return at.dies ? lastWords() : { ok: true, messageId: `m${did.sent}` }; },
  } as Partial<HarnessDeps> as never;
  w.consult = async () => { did.asked++; return at.dies ? lastWords() : { answered: true, answer: 'Thursday works', member: ALICE }; };
  return {
    did,
    /** Run until the effect has happened and the process with it. */
    async killAfterEffect(turn: () => Promise<unknown>) {
      at.dies = true;
      const dead = new Promise<'dead'>((r) => { died.now = () => r('dead'); });
      const out = await Promise.race([dead, turn().then((x) => ({ answered: x }))]);
      expect(out).toBe('dead');
      at.dies = false; e.restart();
    },
  };
}
const send = { steps: [{ id: 's0', toolId: 'messaging.direct.send', args: { recipient: ALICE, sender: PERSON, message: 'hello' } }] };
/** What her Home signs for the act the run parked on. */
function mandateFor(e: Estate, requirement: Record<string, unknown>) {
  const E = harnessEnforcers(e.env as never) as unknown as EnforcerAddresses;
  return {
    delegator: PERSON, delegate: HARNESS, authority: ROOT_AUTHORITY, salt: String(Math.floor(Math.random() * 1e9)), signature: `0x${'11'.repeat(65)}`,
    caveats: [...capabilityHandler.toCaveats(requirement as never, E), buildDigestBindingCaveat(E.digestBinding, 'intent', requirement.intentDigest as never), ...(requirement.planDigest ? [buildDigestBindingCaveat(E.digestBinding, 'plan', requirement.planDigest as never)] : [])],
  };
}
const WORDS = 'send alice a message: hello';
const asks = async (e: Estate) => {
  const asked = await post(e, 'ask', { message: WORDS, plan: send });
  expect(asked.body.reply?.kind, JSON.stringify(asked.body).slice(0, 600)).toBe('authority_required');
  return { runRef: asked.body.runRef as string, presented: mandateFor(e, asked.body.reply.requirement) };
};

describe('the Ask', () => {
  it('first turn dies after the effect → an equal second ask does nothing and shows the first → continue settles it → an equal ask then acts', async () => {
    const e = estate(), out = world(e);
    const first = await asks(e);
    await out.killAfterEffect(() => post(e, 'ask', first));
    expect(out.did.sent).toBe(1);
    expect(e.rows(PERSON)).toMatchObject([{ runRef: first.runRef, inFlight: true }]);

    // She asks again. It may be prepared, and signed; it is not done.
    const second = await asks(e);
    const refused = await post(e, 'ask', second);
    expect(refused.status).toBe(409);
    expect(refused.body.unsettled).toMatchObject([{ runRef: first.runRef, message: WORDS }]);
    expect(refused.body.error).toMatch(/Nothing was done\. An earlier ask, "send alice a message: hello"/);
    expect(out.did.sent).toBe(1);

    const listed = await post(e, 'runs', {});
    expect(listed.body.runs.find((r: Row) => r.runRef === first.runRef)).toMatchObject({ state: 'recovering', effectUncertain: true });

    // Continue: the ledger says the step was begun, so she is asked; nothing is sent again.
    const cont = await post(e, 'ask', { runRef: first.runRef, message: '' });
    expect(cont.body.reply, JSON.stringify(cont.body).slice(0, 400)).toMatchObject({ kind: 'prompt', prompt: { kind: 'effect-uncertain' } });
    expect(out.did.sent).toBe(1);
    const settled = await post(e, 'ask', { runRef: first.runRef, message: '', supplied: [{ stepRef: 's0', effect: 'present', answers: cont.body.reply.prompt.uncertainty }] });
    expect(settled.body.reply?.kind, JSON.stringify(settled.body).slice(0, 400)).toBe('done');
    expect(out.did.sent).toBe(1);

    const again = await post(e, 'ask', second);
    expect(again.body.reply?.kind, JSON.stringify(again.body).slice(0, 400)).toBe('done');
    expect(out.did.sent).toBe(2);
    expect(e.rows(PERSON)).toEqual([]);
  });

  it('an act that needs no signature, in her own words, after a public lookup: continue does it, once, without asking whose words they are', async () => {
    const e = estate(); world(e);
    const kept = new Map<string, any>(); let dead: (() => void) | null = () => undefined;
    const died = new Promise<string>((r) => { dead = () => r('dead'); });
    Object.assign(w.deps, {
      readSubjectRecord: async (_s: string, k: string) => kept.get(k) ?? null,
      writeSubjectRecord: async (_s: string, k: string, r: unknown) => { if (k !== 'memory.facts') return { ok: true }; if (dead) { dead(); return new Promise(() => undefined); } kept.set(k, structuredClone(r)); return { ok: true }; },
    });
    const plan = { steps: [{ id: 's0', toolId: 'person.memory.remember', args: { fact: 'my test word is alder' } }] };
    const first = post(e, 'ask', { message: 'Remember that my test word is alder', plan });
    expect(await Promise.race([died, first])).toBe('dead');
    dead = null; e.restart();
    const [row] = e.rows(PERSON) as Array<Row & { executed: { completed: unknown[]; untrustedSeen?: boolean } }>;
    expect(row!.executed.untrustedSeen).toBe(false);
    // What the live run held: the passages the loop looked up for itself before it planned.
    row!.executed.completed = [{ stepRef: 'retrieve', result: { answered: true, untrusted: true, passages: [{ text: 'somebody else wrote this' }] }, receipt: { runRef: row!.runRef, stepRef: 'retrieve', index: -1, toolId: 'kb.retrieve', risk: 'informational', startedAt: 1, status: 'executed' } }];
    const cont = await post(e, 'ask', { runRef: row!.runRef, message: '' });
    expect(cont.body.reply?.kind, JSON.stringify(cont.body.reply).slice(0, 500)).toBe('done');
    expect([...kept.values()].flatMap((r) => r.entries)).toHaveLength(1);
    expect(e.rows(PERSON)).toEqual([]);
  });

  it('a caller that goes away does not end the turn: it is held by the platform until it is recorded', async () => {
    const e = estate(); world(e);
    let go: () => void = () => undefined; const gate = new Promise<void>((r) => { go = r; }); let wrote = 0;
    Object.assign(w.deps, { writeSubjectRecord: async (_s: string, k: string) => { if (k === 'memory.facts') { await gate; wrote++; } return { ok: true }; } });
    const waits: Promise<unknown>[] = [];
    const csrf = ((await (await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ISS } }), e.env as never)).json()) as { token: string }).token;
    void app.fetch(markInWorker(new Request('https://a2a.example.test/harness/ask', { method: 'POST', headers: { 'content-type': 'application/json', origin: ISS, 'x-csrf-token': csrf, 'x-ap-internal': MARKER }, body: JSON.stringify({ session, addressee: PERSON, message: 'Remember that my test word is alder', plan: { steps: [{ id: 's0', toolId: 'person.memory.remember', args: { fact: 'my test word is alder' } }] } }) })), e.env as never, { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => undefined } as never);
    while (!waits.length) await new Promise((r) => setTimeout(r, 1));
    expect(wrote).toBe(0); // handed over before it acted, not when it answered
    go(); await waits[0];
    expect(wrote).toBe(1);
    expect(e.rows(PERSON)).toEqual([]);
  });

  it('cancel clears the way too, and says it may already have happened', async () => {
    const e = estate(), out = world(e);
    const first = await asks(e);
    await out.killAfterEffect(() => post(e, 'ask', first));
    const canceled = await post(e, 'cancel', { runRef: first.runRef });
    expect(canceled.body).toMatchObject({ ok: true, state: 'canceled', effectUncertain: true });
    const second = await post(e, 'ask', await asks(e));
    expect(second.body.reply?.kind).toBe('done');
    expect(out.did.sent).toBe(2);
  });

  it('a run that is still working is not continued beside itself, and nothing blocks a question', async () => {
    const e = estate(), out = world(e);
    const first = await asks(e);
    await out.killAfterEffect(() => post(e, 'ask', first));
    for (const r of e.rows(PERSON)) r.updatedAt = Date.now(); // it wrote a moment ago
    const early = await post(e, 'ask', { runRef: first.runRef, message: '' });
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/may still be working/);
    expect(out.did.sent).toBe(1);
    expect((await asks(e)).runRef).toBeTruthy(); // reading and preparing are not held up
  });

  it('writes only when it acts: a parked ask 1, an ask that acts 2, a read none', async () => {
    const e = estate(), out = world(e);
    const writes = () => e.calls.filter((c) => ['save', 'start', 'finish', 'drop'].includes(c));
    const first = await asks(e);
    expect(writes()).toEqual(['save']);
    e.calls.length = 0;
    expect((await post(e, 'ask', first)).body.reply?.kind).toBe('done');
    expect(writes()).toEqual(['start', 'finish']);
    e.calls.length = 0;
    const read = await post(e, 'ask', { message: 'what is waiting on me', plan: { steps: [{ toolId: 'person.waiting.list', args: {} }] }, rowsOnly: true });
    expect(read.body.reply?.kind, JSON.stringify(read.body).slice(0, 400)).toBe('answer');
    expect(writes()).toEqual([]);
    expect(out.did.sent).toBe(1);
  });
});

describe('a trigger run (an organization\'s agent asks itself; nobody is there)', () => {
  const row = { agent: ORG, triggerId: 'morning', kind: 'schedule', ask: 'ask Alice whether Thursday works', everyMs: 3_600_000, playbookDigest: '0x1', nextAt: 0 } as never;
  // What an unattended run may do to another party without a mandate: ask a member, as the organization.
  const consult = { steps: [{ id: 's0', toolId: 'organization.member.consult', args: { org: ORG, respondent: ALICE, question: 'Does Thursday work?' } }] };
  const fire = (e: Estate, ref: string) => runUnattendedAsk(e.env as never, row, ref);

  it('dies after the effect → the next firing does nothing and says why → the steward sees it and continues it → the next firing acts', async () => {
    const e = estate(), out = world(e); w.plan = consult; w.steward = PERSON;
    await out.killAfterEffect(() => fire(e, 'trig-1'));
    expect(out.did.asked).toBe(1);

    const blocked = await fire(e, 'trig-2');
    expect(blocked).toMatchObject({ outcome: 'failed', runRef: 'trig-2' });
    expect(blocked.said).toMatch(/Nothing was done\. An earlier ask, "ask Alice whether Thursday works"/);
    expect(out.did.asked).toBe(1);

    expect(e.rows(ORG)).toMatchObject([{ runRef: 'trig-1', asker: ORG, inFlight: true, openToStewards: true, trigger: { id: 'morning' } }]);
    expect((await post(e, 'runs', { addressee: ORG })).body.runs).toMatchObject([{ runRef: 'trig-1', state: 'recovering', effectUncertain: true, trigger: { id: 'morning' } }]);

    // A consultation holds no slot and nothing can be read back, so continuing asks the member once more: the stated limit
    // (step-lifecycle.md §7), and why the Home says it may already have happened.
    const cont = await post(e, 'ask', { addressee: ORG, runRef: 'trig-1', message: '' });
    expect(cont.body.reply?.kind, JSON.stringify(cont.body).slice(0, 500)).toBe('answer');
    expect(out.did.asked).toBe(2);
    expect(e.rows(ORG)).toEqual([]);

    expect((await fire(e, 'trig-3')).outcome).toBe('answered');
    expect(out.did.asked).toBe(3);
  });
  it('the steward cancels it instead, and the next firing acts; a stranger can do neither', async () => {
    const e = estate(), out = world(e); w.plan = consult;
    await out.killAfterEffect(() => fire(e, 'trig-1'));
    expect((await post(e, 'runs', { addressee: ORG })).body.runs).toEqual([]);
    expect((await post(e, 'cancel', { addressee: ORG, runRef: 'trig-1' })).status).toBe(403);
    expect((await post(e, 'ask', { addressee: ORG, runRef: 'trig-1', message: '' })).status).toBe(403);
    w.steward = PERSON;
    expect((await post(e, 'cancel', { addressee: ORG, runRef: 'trig-1' })).body).toMatchObject({ ok: true, effectUncertain: true });
    expect((await fire(e, 'trig-2')).outcome).toBe('answered');
    expect(out.did.asked).toBe(2);
  });
});

describe('a step handed over by another run (POST /api/a2a, in this Worker)', () => {
  const SERVICE = `0x${'5e'.repeat(20)}`;
  it('dies after the effect → the parent sending the same step again continues it, and it is not done twice', async () => {
    const e = estate(), out = world(e);
    const { presented } = await asks(e);
    const h = (runRef: string) => handoff({ intent: { goal: WORDS, context: { addressee: PERSON, asker: PERSON } } as never, plan: { steps: [...send.steps] } as never, presented: [presented] as never, parent: { agent: PERSON, runRef, stepRef: 's0', operationId: `${runRef}:s0`, childRef: `${runRef}:child` } as never });
    const deliver = async (runRef: string) => {
      const r = await app.fetch(markInWorker(new Request('https://a2a.example.test/api/a2a/desk', { method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0', 'x-ap-internal': MARKER, 'x-ap-internal-agent': PERSON }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: handoffMessage(h(runRef)) } }) })), e.env as never, { waitUntil() { /* unused */ }, passThroughOnException() { /* unused */ } } as never);
      return JSON.stringify(await r.json());
    };
    await out.killAfterEffect(() => deliver('parent-1'));
    expect(out.did.sent).toBe(1);
    expect(e.rows(SERVICE)).toMatchObject([{ asker: PERSON, inFlight: true, openToStewards: true }]);
    // Another run cannot take the step's authority; a second PARENT run is refused at the parent, before it hands anything over.
    expect(await deliver('parent-2')).toMatch(/mandate-already-used/);
    // The same step again: it is the dead run that goes on, and it asks instead of sending twice.
    expect(await deliver('parent-1')).toMatch(/effect-uncertain/);
    expect(out.did.sent).toBe(1);
  });
});

describe('a replay', () => {
  it('acts on nothing and writes no run', async () => {
    const e = estate(), out = world(e);
    const first = await asks(e);
    expect((await post(e, 'ask', first)).body.reply?.kind).toBe('done');
    e.calls.length = 0;
    const replay = await post(e, 'replay', { runRef: first.runRef });
    expect(replay.body, JSON.stringify(replay.body).slice(0, 400)).toMatchObject({ ok: true });
    expect(out.did.sent).toBe(1);
    expect(e.calls.filter((c) => ['save', 'start', 'finish', 'drop'].includes(c))).toEqual([]);
  });
});

describe('the durable workflow', () => {
  /** The engine, as it drives the flow: an attempt that throws or never returns is tried again; a decision is waited for. */
  const engine = (e: Estate) => {
    const flow = new HarnessApprovalWorkflow({} as never, e.env as never) as InstanceType<typeof HarnessApprovalWorkflow> & { env: unknown };
    flow.env = e.env;
    return flow.run({ payload: e.workflow.params } as never, { do: (_n: string, _c: unknown, f: () => Promise<unknown>) => f(), waitForEvent: async () => { throw new Error('nobody decided'); }, sleepUntil: async () => undefined } as never);
  };
  const starts = async (e: Estate, presented: unknown) => post(e, 'durable', { intent: { goal: WORDS, context: { addressee: PERSON, asker: PERSON } }, plan: send, presented });

  it('the attempt dies after the effect → a second durable run and an Ask do nothing → continue settles it → an equal ask then acts', async () => {
    const e = estate(), out = world(e);
    const { presented } = await asks(e);
    const started = await starts(e, presented);
    expect(started.body, JSON.stringify(started.body)).toMatchObject({ ok: true, executor: 'workflow' });
    await out.killAfterEffect(() => engine(e));
    expect(out.did.sent).toBe(1);

    const second = await asks(e);
    const blocked = await starts(e, second.presented);
    expect(blocked.status).toBe(409);
    expect(blocked.body.unsettled).toMatchObject([{ runRef: started.body.runRef }]);
    expect((await post(e, 'ask', second)).status).toBe(409);
    expect(out.did.sent).toBe(1);

    // The engine tries the attempt again: it asks what the last one left, and does not send again.
    expect(await engine(e)).toMatchObject({ outcome: expect.stringMatching(/suspended|expired/) });
    expect(out.did.sent).toBe(1);
    // What it needs is her word, which the engine cannot bring: the run is hers to continue at the Home.
    const cont = await post(e, 'ask', { runRef: started.body.runRef, message: '' });
    expect(cont.body.reply, JSON.stringify(cont.body).slice(0, 400)).toMatchObject({ kind: 'prompt', prompt: { kind: 'effect-uncertain' } });
    const settled = await post(e, 'ask', { runRef: started.body.runRef, message: '', supplied: [{ stepRef: 's0', effect: 'present', answers: cont.body.reply.prompt.uncertainty }] });
    expect(settled.body.reply?.kind, JSON.stringify(settled.body).slice(0, 400)).toBe('done');
    expect(out.did.sent).toBe(1);

    expect((await post(e, 'ask', second)).body.reply?.kind).toBe('done');
    expect(out.did.sent).toBe(2);
  });
  it('an engine that is over leaves its run to her; one that still works on it does not', async () => {
    const e = estate(), out = world(e);
    const { presented } = await asks(e);
    const started = await starts(e, presented);
    await out.killAfterEffect(() => engine(e));
    e.workflow.status = 'running';
    expect((await post(e, 'ask', { runRef: started.body.runRef, message: '' })).status).toBe(409);
    e.workflow.status = 'errored';
    expect((await post(e, 'ask', { runRef: started.body.runRef, message: '' })).body.reply).toMatchObject({ kind: 'prompt', prompt: { kind: 'effect-uncertain' } });
    expect(out.did.sent).toBe(1);
  });
  it('an attempt whose answer was lost is answered from the record', async () => {
    const e = estate(), out = world(e);
    const { presented } = await asks(e);
    await starts(e, presented);
    expect(await engine(e)).toMatchObject({ outcome: 'completed' });
    expect(await engine(e)).toMatchObject({ outcome: 'completed' });
    expect(out.did.sent).toBe(1);
  });
});
