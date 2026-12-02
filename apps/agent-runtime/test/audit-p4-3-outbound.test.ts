// Negative twin for audit 2026-12-02 P4-3: the outbound confirmation (RUN-4) covered one tool; the app's own tools that
// send a run's words or arguments to another party declared nothing, so untrusted text could route data out unasked.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { ENGAGEMENT_INVOKE_TOOL } from '../src/enterprise-tools.js';
import { WEB_TOOLS } from '../src/web-read.js';
import { WEB_SEARCH_TOOLS } from '../src/web-search.js';
import { MEMBER_CONSULT_TOOL } from '../src/member-consult.js';
import { ENGAGEMENT_PROBE_TOOL } from '../src/engagement-probe.js';
import { mcpConnectorTools, type McpConnectorRecordV1 } from '../src/connectors/mcp-connector.js';

describe('every tool whose arguments leave the run declares outbound (audit P4-3)', () => {
  it('engagement, the web read and search, the member consult, the probe and every external MCP tool', () => {
    for (const t of [ENGAGEMENT_INVOKE_TOOL, ...WEB_TOOLS, ...WEB_SEARCH_TOOLS, MEMBER_CONSULT_TOOL, ENGAGEMENT_PROBE_TOOL]) expect(t.outbound, t.id).toBeTruthy();
    const rec = { type: 'ap.mcp-connector.v1', id: 'abc1234', name: 'Notes', url: 'https://n.example/mcp', attachedAt: 'x', hasToken: false, server: { name: null, version: null, protocolVersion: null, instructions: null },
      tools: [{ name: 'search', description: '', inputSchema: { type: 'object', properties: {} }, kind: 'read', why: 'declared' }, { name: 'send', description: '', inputSchema: { type: 'object', properties: {} }, kind: 'act', why: 'declared-act' }] } as unknown as McpConnectorRecordV1;
    for (const t of mcpConnectorTools([rec])) expect(t.outbound, t.id).toBeTruthy();
  });
});
