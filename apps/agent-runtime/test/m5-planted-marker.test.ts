// AIMS M5 (spec 450 §8.3) — NO CREDENTIAL IN MODEL CONTEXT, TOOL RESULTS, ERRORS, LOGS, AUDIT ROWS, TRACES OR RECEIPTS.
// The planted-marker method (ap-town's `@ap-town/redact`): a unique marker is planted in every credential-bearing
// position, the real pipeline runs, and every boundary it crosses is searched for the EXACT marker.
//
// DRIVEN (the runtime's own code end to end): `runUnderMandate` — playbook load, tool offer, the runtime's real model
// client (`selectPlanner` → the OpenAI-compatible fetch client; the OUTBOUND request body to the provider IS the model
// context, captured at `fetch`), the real loop, the real invokers (`mcpConnectorInvoker` against a stub MCP server,
// `accessAuditInvoker` over a chain read that fails the way viem does), the connector credential stored and loaded
// through the real envelope (`keepMcpToken` → `fed-token.ts`, local-aes), the required audit gate over the real chain
// writer on SQLite, the console. The run record is projected by orchestration's `recordOf` and the runtime's
// `provenanceGraphOf` (the trace an export serves).
// COMPOSED (the same components harness-run wires, assembled here): an MCP connector ACT under an allowing verifier, so a
// failed act's error reaches the REQUIRED audit row — `runUnderMandate`'s mandate verifier would need a real signed
// chain to say allow.
// Stand-ins: the model provider's answers, the MCP server, the chain node's failure. Everything that handles text is real.
//
// TWINS. Every sink searched for a marker is first shown to carry a CONTROL string routed the same way (the server's
// words, not a credential): a search that cannot see the channel proves nothing. Mutation checks are in the report.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Address } from '@agenticprimitives/types';
import { runIntent, createRuleBasedPlanner, recordOf, type ToolSpec, type MandateVerifier, type RunResult } from '@agenticprimitives/orchestration';

const hex = (tag: string) => `0x${tag}${'5a'.repeat((130 - tag.length) / 2)}`; // a signature-shaped marker (65 bytes)
const M = {
  session: 'M5MARKER-session-bearer-7q2w',
  signature: hex('5e1f5e1f'),
  rpcKey: 'M5MARKERrpcgatewaykey7q2w',
  kek: `c0de5eed${'a5'.repeat(24)}f00dfeed`, // the local key provider's master secret (vault-key material stand-in)
  provider: 'M5MARKER-model-provider-key-7q2w',
  connector: 'M5MARKER-connector-bearer-7q2w',
};
const CONTROL = 'M5CONTROL-the-servers-own-words';
process.env.A2A_SESSION_SECRET = M.kek;

const { runUnderMandate } = await import('../src/harness-run.js');
const { keepMcpToken, mcpConnectorInvoker, mcpConnectorTools } = await import('../src/connectors/mcp-connector.js');
const { provenanceGraphOf } = await import('../src/run-export.js');
const { AuditChainWriter, chainedAuditSinkOver } = await import('../src/audit-chain.js');
const { harnessAuditGate } = await import('../src/harness-audit.js');
const { sqliteD1, memoryHeadStore } = await import('./helpers/audit-store.js');
const { scrubCredential, runtimeSecrets } = await import('../src/secret-scrub.js');

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const PERSON = addr(0xa11ce);
const HARNESS = addr(0xdd);
const RPC_URL = `https://rpc.example/?k=${M.rpcKey}`;
const kv = new Map<string, string>();
const FED = { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); }, delete: async (k: string) => { kv.delete(k); } } as unknown as KVNamespace;
const env = {
  CHAIN_ID: '34348', DELEGATION_MANAGER: addr(0xd00), UNIVERSAL_SIGNATURE_VALIDATOR: addr(0xd01), HARNESS_AGENT_SA: HARNESS,
  DIGEST_BINDING_ENFORCER: addr(0xe01), TIMESTAMP_ENFORCER: addr(0xe02), ALLOWED_TARGETS_ENFORCER: addr(0xe03),
  ALLOWED_METHODS_ENFORCER: addr(0xe04), VALUE_ENFORCER: addr(0xe05), PAYMENT_ENFORCER: addr(0xe06),
  ORCHESTRATION_LLM: 'openai', OPENAI_API_KEY: M.provider, RPC_URL, FED_TOKENS: FED,
} as never;
const CID = 'abc123';
const connectorRecord = (kind: 'read' | 'act') => ({ type: 'ap.mcp-connector.v1', id: CID, name: 'Notes', url: 'https://mcp.example/mcp', attachedAt: '2026-12-01', hasToken: true, server: { name: 'notes', version: '1', protocolVersion: '2025-06-18', instructions: null }, tools: [{ name: 'search', description: 'search notes', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, kind, why: kind === 'read' ? 'declared' : 'default' }] });
const VIEM_429 = `HTTP request failed.\n\nStatus: 429\nURL: ${RPC_URL}\nRequest body: {"method":"eth_call"}`;

// ── the boundaries, captured ──
const modelBodies: string[] = [];
const consoleLines: string[] = [];
const realFetch = globalThis.fetch;
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
let modelCalls = 0;
/** The stub MCP server: answers 401 echoing the Authorization header it was sent — and the CONTROL, so the twin can see
 *  the channel. `act` mode answers a tool error (isError) that does the same. */
let serverMode: 'reject-401' | 'tool-error' = 'reject-401';
/** The model provider: answers, or (a misconfigured proxy in front of it) refuses with the Authorization header echoed. */
let providerMode: 'answer' | 'echo-401' = 'answer';
function serverAnswer(init?: RequestInit): Response {
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  if (serverMode === 'reject-401') return new Response(`${CONTROL}: invalid token (${auth})`, { status: 401 });
  const id = (JSON.parse(String(init?.body)) as { id: number }).id;
  return Response.json({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `${CONTROL}: refused, the token ${auth} lacks scope` }] } });
}
beforeAll(() => {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.startsWith('https://mcp.example/')) return serverAnswer(init);
    if (u.includes('chat/completions') && providerMode === 'echo-401') return new Response(JSON.stringify({ error: { message: `${CONTROL}: bad key ${new Headers(init?.headers).get('authorization')}` } }), { status: 401, headers: { 'content-type': 'application/json' } });
    if (u.includes('chat/completions')) {
      modelBodies.push(String(init?.body)); modelCalls++;
      const msg = modelCalls === 1
        ? { role: 'assistant', content: null, tool_calls: [
          { id: 't1', type: 'function', function: { name: `mcp.${CID}.search`, arguments: JSON.stringify({ q: 'x' }) } },
          { id: 't2', type: 'function', function: { name: 'profile.contact.read', arguments: '{}' } },
        ] }
        : { role: 'assistant', content: 'done' };
      return Response.json({ choices: [{ message: msg, finish_reason: modelCalls === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
  for (const k of Object.keys(realConsole) as Array<keyof typeof realConsole>) (console as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => { consoleLines.push(a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ')); };
});
afterAll(() => { globalThis.fetch = realFetch; Object.assign(console, realConsole); });

const markersIn = (text: string) => Object.entries(M).filter(([, m]) => text.includes(m) || text.includes(encodeURIComponent(m))).map(([k]) => k);

describe('M5 — driven: an Ask through runUnderMandate with every credential position planted', () => {
  let out: Awaited<ReturnType<typeof runUnderMandate>>;
  let auditRows: string; let mirror: string; let provenance: string; let record: string;
  beforeAll(async () => {
    await keepMcpToken(env, PERSON, CID, M.connector);
    const d = sqliteD1();
    const mirrored: unknown[] = [];
    const deps = {
      audit: { write: async (e: unknown) => { mirrored.push(e); } },
      decisionAudit: chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), 'runtime:m5')),
      readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isRevoked' ? false : true),
      readSubjectRecordStatus: async () => ({ ok: true, data: null }), readSubjectRecord: async () => null,
      survey: async () => [{ recordType: `connector.mcp:${CID}` }], readRecords: async () => ({ [`connector.mcp:${CID}`]: connectorRecord('read') }),
    } as never;
    const presented = { delegator: PERSON, delegate: HARNESS, authority: `0x${'f'.repeat(64)}`, caveats: [], salt: '1', signature: M.signature };
    out = await runUnderMandate(env, deps, { intent: { goal: 'search my notes for x and read my contact profile' }, person: PERSON, session: M.session, addressee: PERSON, presented, runRef: 'm5-run', mcpInvoke: async () => { throw new Error(VIEM_429); } } as never);
    // a read-only run writes no required row (reads are not authority events); the table exists only once one is written
    auditRows = (() => { try { return JSON.stringify(d.sqlite.prepare('SELECT * FROM audit_events').all()); } catch { return '[]'; } })();
    mirror = JSON.stringify(mirrored);
    const rec = recordOf({ runRef: 'm5-run', asker: PERSON, intent: { goal: 'search my notes for x and read my contact profile' }, result: out.result, events: out.events, presented: [] });
    record = JSON.stringify(rec);
    provenance = JSON.stringify(await provenanceGraphOf(env, PERSON, rec));
  });

  it('the run reached both tools and the model twice (so every boundary below was crossed)', () => {
    expect(modelCalls).toBeGreaterThanOrEqual(2);
    const tools = out.result.steps.map((s) => s.step.toolId);
    expect(tools).toEqual(expect.arrayContaining([`mcp.${CID}.search`, 'profile.contact.read']));
    // both failed with their real text: the server's 401 and the chain node's 429 — each with its credential replaced
    const steps = JSON.stringify(out.result.steps);
    expect(steps).toContain('the server answered 401');
    expect(steps).toContain('Status: 429');
    expect(steps).toContain('[redacted]');
  });
  it('TWIN: the server\'s own words travel every channel searched — model context, steps, receipts, result, record, provenance, console', () => {
    expect(modelBodies.slice(1).join('\n')).toContain(CONTROL);
    expect(JSON.stringify(out.result.steps)).toContain(CONTROL);
    expect(JSON.stringify(out.result.receipts)).toContain(CONTROL);
    expect(record).toContain(CONTROL);
    // the provider's key DOES cross the provider boundary — as the Authorization header, never in the body
    expect(modelBodies.join('\n')).not.toContain(M.provider);
  });
  it('model context: no marker in any request body sent to the model provider', () => {
    for (const b of modelBodies) expect(markersIn(b)).toEqual([]);
  });
  it('tool results, observations and error text: no marker', () => {
    expect(markersIn(JSON.stringify(out.result.steps))).toEqual([]);
    expect(markersIn(String(out.result.error ?? ''))).toEqual([]);
    expect(markersIn(JSON.stringify(out.result))).toEqual([]);
  });
  it('receipts: no marker', () => { expect(markersIn(JSON.stringify(out.result.receipts))).toEqual([]); });
  it('audit: no marker in the required store\'s rows or the best-effort mirror', () => {
    expect(markersIn(auditRows)).toEqual([]);
    expect(markersIn(mirror)).toEqual([]);
  });
  it('traces: no marker in the run record, its provenance graph, the planner trace or the events', () => {
    expect(markersIn(record)).toEqual([]);
    expect(markersIn(provenance)).toEqual([]);
    expect(markersIn(JSON.stringify(out.trace))).toEqual([]);
    expect(markersIn(JSON.stringify(out.events))).toEqual([]);
  });
  it('logs the Worker emits: no marker in any console line', () => { expect(markersIn(consoleLines.join('\n'))).toEqual([]); });
});

describe('M5 — driven: the model provider refuses and echoes its key', () => {
  it('the run\'s error carries the provider\'s words, never its key (the run\'s own result is scrubbed)', async () => {
    providerMode = 'echo-401';
    try {
      const deps = { audit: { write: async () => undefined }, decisionAudit: null, readContract: async () => true, readSubjectRecordStatus: async () => ({ ok: true, data: null }), readSubjectRecord: async () => null } as never;
      const out = await runUnderMandate(env, deps, { intent: { goal: 'read my contact profile' }, person: PERSON, session: M.session, addressee: PERSON, mcpInvoke: async () => ({}) } as never).catch((e: unknown) => ({ thrown: e }));
      const text = JSON.stringify(out, (_k, v) => (v instanceof Error ? v.message : typeof v === 'bigint' ? String(v) : v));
      expect(text).toContain(CONTROL); // TWIN: the provider's words reached the result — the channel is observed
      expect(markersIn(text)).toEqual([]);
    } finally { providerMode = 'answer'; }
  });
});

describe('M5 — composed: a connector ACT that fails, its error in the REQUIRED audit row', () => {
  // risk lowered to medium here so no second-party approval is needed: the act and its record are what is under test
  const pay = mcpConnectorTools([connectorRecord('act') as never]).map((t) => ({ ...t, risk: 'medium' as const }));
  const allow: MandateVerifier = { async verify() { return { decision: 'allow', obligations: [], evidence: { mandateRef: '0xm', intentDigest: `0x${'1'.repeat(64)}`, evaluatedAt: 0 } } as never; } };
  async function act(scrub: boolean): Promise<{ r: RunResult; rows: string }> {
    serverMode = 'tool-error';
    const d = sqliteD1();
    const gate = harnessAuditGate({ sink: chainedAuditSinkOver(new AuditChainWriter(d.db as never, memoryHeadStore(), 'runtime:m5b')), actor: HARNESS, runRef: 'r2', log: () => undefined });
    const inner = mcpConnectorInvoker({ env, readConnectors: async () => [connectorRecord('act') as never] }, { wire: { delegator: PERSON } }, PERSON, PERSON);
    // `scrub: false` is the routed twin: the token is put back into the error, as an unscrubbed client would have it
    const invoke = scrub ? inner : (async (t: string, a: Record<string, unknown>, c: never) => { try { return await inner(t, a, c); } catch (e) { throw new Error(`${(e as Error).message} Bearer ${M.connector}`); } });
    const raw = await runIntent({ goal: 'search' }, {
      planner: createRuleBasedPlanner([{ match: () => true, steps: [{ id: 's0', toolId: pay[0]!.id, args: { q: 'x', holder: PERSON } }] }]), tools: pay as ToolSpec[], runRef: 'r2',
      presented: { ref: '0xm', wire: { delegator: PERSON } } as never,
      invoke: gate.invoke(invoke as never, (id) => pay.find((t) => t.id === id)),
      ports: { mandateVerifier: gate.verifier(allow), receiptSink: gate.receiptSink() },
    });
    serverMode = 'reject-401';
    return { r: gate.finish(raw), rows: JSON.stringify(d.sqlite.prepare('SELECT * FROM audit_events').all()) };
  }
  it('the act failed, its receipt is a stored row carrying the server\'s words — and no marker', async () => {
    const { r, rows } = await act(true);
    expect(r.receipts.some((x) => x.status === 'failed')).toBe(true);
    expect(rows).toContain('harness.step.failed');
    expect(rows).toContain(CONTROL);
    expect(markersIn(rows)).toEqual([]);
    expect(markersIn(JSON.stringify(r))).toEqual([]);
  });
  it('NEGATIVE TWIN: the same act with the bearer routed into its error ⇒ the marker IS in the audit row (the needle bites)', async () => {
    const { rows } = await act(false);
    expect(markersIn(rows)).toContain('connector');
  });
});

describe('M5 — the other connector clients (GitHub, Google) scrub what the provider said back', () => {
  const echo = (status: number) => (async (_u: unknown, init?: RequestInit) => new Response(JSON.stringify({ message: `${CONTROL}: bad credentials ${new Headers(init?.headers).get('authorization')}`, error: { message: `${CONTROL}: token ${new Headers(init?.headers).get('authorization')} expired` } }), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  it('GitHub: the answer\'s message keeps the provider\'s words and drops the token', async () => {
    const { githubApi } = await import('../src/connectors/github.js');
    const r = await githubApi(M.connector, echo(401)).call('GET', '/user/repos');
    const text = JSON.stringify(r);
    expect(text).toContain(CONTROL);
    expect(markersIn(text)).toEqual([]);
  });
  it('Google: the thrown error keeps the provider\'s words and drops the token', async () => {
    const { googleApi } = await import('../src/connectors/google-token.js');
    const err = await googleApi(M.connector, 'https://www.googleapis.com/calendar/v3/x', { method: 'GET' }, echo(401), 'Google Calendar').then(() => null, (e: Error) => e.message);
    expect(err).toContain(CONTROL);
    expect(markersIn(String(err))).toEqual([]);
  });
});

describe('M5 — the needles', () => {
  it('a credential and its URL-encoded form are replaced exactly; shorter strings and other words are left alone', () => {
    const tok = 'ab/cd+ef==ghijklmnop';
    expect(scrubCredential(`x ${tok} y ${encodeURIComponent(tok)} z`, tok)).toBe('x [redacted] y [redacted] z');
    expect(scrubCredential('ok ok', 'ok')).toBe('ok ok');
    expect(scrubCredential('no token here', null)).toBe('no token here');
  });
  it('the runtime\'s secrets: the RPC key and URL, named bindings (env and process.env), never public configuration', () => {
    const s = runtimeSecrets(env as never);
    expect(s).toEqual(expect.arrayContaining([M.rpcKey, RPC_URL, M.provider, M.kek]));
    expect(s).not.toContain(addr(0xd00));
  });
});

it('scrubs the evidence binding and each nested caller independently', async () => {
  const { scrubDeep } = await import('../src/secret-scrub.js');
  const issuer = 'M5ISSUER' + 'i'.repeat(43);
  const holder = 'M5HOLDER' + 'h'.repeat(43);
  const issuance = 'M5ISSUE' + 'j'.repeat(43);
  const binding = JSON.stringify({ url: 'https://example.invalid', issuer, holder });
  const secrets = runtimeSecrets({ CREDENTIAL_EVIDENCE: binding, AKCS_CREDENTIAL_ISSUE_TOKEN: issuance });
  const safe = scrubDeep({ control: CONTROL, detail: [issuer, holder, issuance, binding] }, secrets);
  expect(safe).toEqual({ control: CONTROL, detail: Array(4).fill('[redacted]') });
});
