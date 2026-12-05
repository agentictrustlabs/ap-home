// Run against a disposable loopback AKCS tenant provisioned for fed-token in DEV_LOCAL.
// The local MCP test peer serves one read. No Faithnet credential or endpoint is used.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { dropMcpToken, keepMcpToken, mcpConnectorInvoker, mcpToolId, probeMcpServer, type McpEnv } from '../src/connectors/mcp-connector.js';

const base = new URL(process.env.AIMS_LOCAL_AKCS_URL ?? '');
assert.equal(base.hostname, '127.0.0.1');
assert.equal(base.protocol, 'http:');
const caller = process.env.AIMS_LOCAL_ENVELOPE_CALLER;
assert.ok(caller, 'expected the disposable tenant caller');
const holder = '0x0000000000000000000000000000000000000001';
const entries = new Map<string, string>();
const env = { A2A_KMS_BACKEND: 'agentic-kms', AKCS_BASE_URL: base.origin, AKCS_TENANT_ID: 'aims-local',
  AKCS_MCP_ENVELOPE_TOKEN: caller, AKCS_ACCEPTED_PROTECTION_LEVELS: 'DEV_LOCAL',
  FED_TOKENS: { get: async (key: string) => entries.get(key) ?? null, put: async (key: string, value: string) => { entries.set(key, value); },
    delete: async (key: string) => { entries.delete(key); } } } as unknown as McpEnv;
const prior = randomUUID();
const replacement = randomUUID();
let expected = prior;
let resourceCalls = 0;
const peer: typeof fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body));
  assert.ok(new Headers(init?.headers).get('authorization') === 'Bearer ' + expected);
  let result: unknown;
  switch (body.method) {
    case 'initialize': result = { protocolVersion: '2025-06-18', serverInfo: { name: 'local-calendar', version: '1' } }; break;
    case 'tools/list': result = { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }; break;
    case 'tools/call': assert.equal(body.params.name, 'read'); resourceCalls++; result = { content: [{ type: 'text', text: 'fixture' }] }; break;
    default: throw new Error('unexpected MCP request');
  }
  return Response.json({ jsonrpc: '2.0', id: body.id, result });
};
const rec = await probeMcpServer({ name: 'Local fixture', url: 'https://calendar.example/mcp', token: prior, reads: ['read'] }, peer);
const invoke = mcpConnectorInvoker({ env, readConnectors: async () => [rec], fetch: peer }, null, holder, holder);
const read = () => invoke(mcpToolId(rec.id, 'read'), {}, {} as never) as Promise<{ called?: boolean; refused?: string }>;
const deadline = Math.floor(Date.now() / 1000) + 8;
try {
  await keepMcpToken(env, holder, rec.id, prior, deadline);
  assert.equal(entries.size, 1);
  assert.ok(![...entries.values()][0]!.includes(prior), 'the test bearer must only be stored as ciphertext');
  assert.equal((await read()).called, true);
  await wait(Math.max(0, deadline * 1000 - Date.now()));
  assert.ok((await read()).refused);
  assert.equal(resourceCalls, 1);
  expected = replacement;
  await keepMcpToken(env, holder, rec.id, replacement, Math.floor(Date.now() / 1000) + 30);
  assert.equal((await read()).called, true);
  assert.equal(resourceCalls, 2);
} finally { await dropMcpToken(env, holder, rec.id); }
assert.equal(entries.size, 0);
console.log(JSON.stringify({ observedAt: new Date().toISOString(), custody: 'loopback AKCS', protection: 'DEV_LOCAL',
  purpose: 'fed-token', beforeExpiry: 'called', afterExpiry: 'refused before network', afterReattach: 'called', recordsAfterCleanup: entries.size }));
