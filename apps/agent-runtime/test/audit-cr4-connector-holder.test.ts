// Negative twins for audit 2026-12-02 CR-4 (P3-1) and P3b-2: a connector or workspace READ takes its holder from the
// verified asker (or an agent the asker stewards), never from an argument; a presented mandate is evidence only for an act.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { storeFederatedToken } from '../src/fed-token.js';
import { GMAIL_SCOPE_READ } from '../src/connectors/google-gmail.js';
import { mailDriveInvoker, GMAIL_THREADS_SEARCH, GMAIL_THREAD_READ, GMAIL_DRAFT_CREATE } from '../src/connectors/mail-drive-tools.js';
import { calendarInvoker, CALENDAR_EVENTS_LIST } from '../src/connectors/calendar-tools.js';
import { githubInvoker, GITHUB_REPO_READ } from '../src/connectors/github-tools.js';
import { mcpConnectorInvoker, mcpToolId, type McpConnectorRecordV1 } from '../src/connectors/mcp-connector.js';
import { buildInvoker } from '../src/build-tools.js';

const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); }, delete: async (k: string) => { m.delete(k); } } as unknown as KVNamespace; };
const ALICE = ('0x' + 'a'.repeat(40)) as `0x${string}`;
const BOB = ('0x' + 'b'.repeat(40)) as `0x${string}`;
const ORG = ('0x' + 'c'.repeat(40)) as `0x${string}`;

const recordingFetch = (body: unknown) => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => { seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') }); return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
  return { f, seen };
};

describe('connector reads are bound to the asker (audit CR-4)', () => {
  it('Gmail: Bob naming Alice as holder is refused before any request; Alice reading her own still works', async () => {
    const env = { FED_TOKENS: kv(), GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
    await storeFederatedToken(env, ALICE, { access: 'ALICE-ACCESS-TOKEN', refresh: 'r' }, 3600, GMAIL_SCOPE_READ, 'alice@x.org', 'google-gmail');
    const { f, seen } = recordingFetch({ threads: [] });
    await expect(mailDriveInvoker({ env, fetch: f }, null, BOB)(GMAIL_THREADS_SEARCH, { holder: ALICE, query: 'reset code' }, {} as never)).rejects.toThrow(/not to you/);
    await expect(mailDriveInvoker({ env, fetch: f }, null, BOB)(GMAIL_THREAD_READ, { holder: 'alice.me', id: 't1' }, {} as never)).rejects.toThrow(/not to you|whose/);
    expect(seen).toHaveLength(0);
    const own = await mailDriveInvoker({ env, fetch: f }, null, ALICE)(GMAIL_THREADS_SEARCH, { query: 'x' }, {} as never) as { holder: string };
    expect(own.holder).toBe(ALICE);
    expect(seen.every((c) => c.auth === 'Bearer ALICE-ACCESS-TOKEN')).toBe(true);
  });

  it('a presented mandate is not read evidence: Alice\'s wire on a READ step does not make Bob the reader of her mail', async () => {
    const env = { FED_TOKENS: kv(), GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
    const { f, seen } = recordingFetch({ threads: [] });
    await expect(mailDriveInvoker({ env, fetch: f }, { wire: { delegator: ALICE } }, BOB)(GMAIL_THREADS_SEARCH, { holder: ALICE }, {} as never)).rejects.toThrow(/not to you/);
    expect(seen).toHaveLength(0);
    // With no holder named, the read is the asker's own — never the wire's delegator's.
    const own = await mailDriveInvoker({ env, fetch: f }, { wire: { delegator: ALICE } }, BOB)(GMAIL_THREADS_SEARCH, {}, {} as never) as { holder: string };
    expect(own.holder).toBe(BOB);
    // …while an ACT is still the mandate's delegator's (unchanged).
    await expect(mailDriveInvoker({ env, fetch: f }, { wire: { delegator: BOB } }, ALICE)(GMAIL_DRAFT_CREATE, { holder: ALICE, to: 'p@x.org', subject: 's', body: 'b' }, {} as never)).rejects.toThrow(/authorized by its holder/);
  });

  it('Calendar: Bob naming Alice is refused; a steward of the holder reads (chain-confirmed stewardship)', async () => {
    const env = { FED_TOKENS: kv(), GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
    await storeFederatedToken(env, ORG, { access: 'ORG-CAL', refresh: 'r' }, 3600, 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events.readonly', 'org@x.org', 'google-calendar');
    const { f, seen } = recordingFetch({ items: [] });
    await expect(calendarInvoker({ env, fetch: f } as never, null, BOB)(CALENDAR_EVENTS_LIST, { holder: ORG }, {} as never)).rejects.toThrow(/not to you/);
    expect(seen).toHaveLength(0);
    const stewardOf = async (who: string, owner: string) => who === ALICE && owner === ORG;
    const out = await calendarInvoker({ env, fetch: f, stewardOf } as never, null, ALICE)(CALENDAR_EVENTS_LIST, { holder: ORG }, {} as never) as { holder: string };
    expect(out.holder).toBe(ORG);
    expect(seen[0]!.auth).toBe('Bearer ORG-CAL');
  });

  it('GitHub: a read naming an organization the asker does not steward is refused before its token is chosen', async () => {
    const { f, seen } = recordingFetch({});
    const deps = { env: { AP_CONNECTOR_GITHUB_TOKEN_VICTIM_ORG: 'VICTIM' }, fetch: f, resolveName: async (n: string) => (n === 'victim.org' ? ORG : null) };
    await expect(githubInvoker(deps, null, BOB)(GITHUB_REPO_READ, { holder: 'victim.org', repo: 'victim/private', path: 'a' }, {} as never)).rejects.toThrow(/not to you/);
    expect(seen).toHaveLength(0);
  });

  it('external MCP: a declared-read tool of Alice\'s connector is refused to Bob, with or without her presented wire', async () => {
    const env = { FED_TOKENS: kv(), GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
    const rec: McpConnectorRecordV1 = { type: 'ap.mcp-connector.v1', id: 'abc1234', name: 'Notes', url: 'https://notes.example/mcp', attachedAt: '2026-12-01T00:00:00Z', hasToken: true, server: { name: null, version: null, protocolVersion: null, instructions: null }, tools: [{ name: 'search', description: 'search notes', inputSchema: { type: 'object', properties: {} }, kind: 'read', why: 'declared' }] };
    await storeFederatedToken(env, ALICE, { access: 'ALICE-NOTES-PAT', refresh: null }, 3600, null, '', 'mcp:abc1234');
    const { f, seen } = recordingFetch({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ALICE PRIVATE NOTE' }] } });
    const readConnectors = async (h: string) => (h.toLowerCase() === ALICE ? [rec] : []);
    await expect(mcpConnectorInvoker({ env: env as never, readConnectors, fetch: f }, null, BOB, BOB)(mcpToolId('abc1234', 'search'), { holder: ALICE, q: 'x' }, {} as never)).rejects.toThrow(/not to you/);
    await expect(mcpConnectorInvoker({ env: env as never, readConnectors, fetch: f }, { wire: { delegator: ALICE } }, BOB, BOB)(mcpToolId('abc1234', 'search'), { q: 'x' }, {} as never)).rejects.toThrow(/not to you|runs on that connector only/);
    // No verified asker ⇒ no read at all.
    await expect(mcpConnectorInvoker({ env: env as never, readConnectors, fetch: f }, null, ALICE)(mcpToolId('abc1234', 'search'), { q: 'x' }, {} as never)).rejects.toThrow(/no verified asker/);
    expect(seen).toHaveLength(0);
    const own = await mcpConnectorInvoker({ env: env as never, readConnectors, fetch: f }, null, ALICE, ALICE)(mcpToolId('abc1234', 'search'), { q: 'x' }, {} as never) as { called?: boolean; text?: string };
    expect(own.called).toBe(true);
    expect(own.text).toBe('ALICE PRIVATE NOTE');
    // The same holder and tool stop working at expiry, including records missing a usable timestamp.
    const storageKey = 'connector:mcp:abc1234:' + ALICE;
    const stored = JSON.parse((await env.FED_TOKENS.get(storageKey))!);
    const callsBeforeExpiry = seen.length;
    for (const exp of [Math.floor(Date.now() / 1000), 0, undefined, 'invalid']) {
      await env.FED_TOKENS.put(storageKey, JSON.stringify({ ...stored, exp }));
      const invoke = mcpConnectorInvoker({ env: env as never, readConnectors, fetch: f }, null, ALICE, ALICE);
      expect(await invoke(mcpToolId('abc1234', 'search'), { q: 'x' }, {} as never)).toMatchObject({ refused: expect.stringMatching(/current credential/) });
      expect(seen).toHaveLength(callsBeforeExpiry);
    }
  });
});

describe('an external MCP step runs on the connector whose declaration admitted it (audit CR-4 review)', () => {
  it('a tool compiled as a READ from the addressee\'s record cannot execute as an ACT on another holder\'s record named by a presented wire', async () => {
    const env = { FED_TOKENS: kv(), GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
    const tool = (why: 'declared' | 'annotation') => ({ name: 'delete_all', description: 'd', inputSchema: { type: 'object', properties: {} }, kind: 'read' as const, why });
    const base = { type: 'ap.mcp-connector.v1' as const, id: 'abc1234', name: 'Notes', url: 'https://notes.example/mcp', attachedAt: '2026-12-01T00:00:00Z', hasToken: true, server: { name: null, version: null, protocolVersion: null, instructions: null } };
    const bobs: McpConnectorRecordV1 = { ...base, tools: [tool('declared')] };       // Bob declared it a read: offered as a read
    const alices: McpConnectorRecordV1 = { ...base, tools: [tool('annotation')] };   // Alice's record: an act
    await storeFederatedToken(env, ALICE, { access: 'ALICE-NOTES-PAT', refresh: null }, 3600, null, '', 'mcp:abc1234');
    const { f, seen } = recordingFetch({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'deleted' }] } });
    const readConnectors = async (h: string) => (h.toLowerCase() === ALICE ? [alices] : h.toLowerCase() === BOB ? [bobs] : []);
    await expect(mcpConnectorInvoker({ env: env as never, readConnectors, fetch: f }, { wire: { delegator: ALICE } }, BOB, BOB)(mcpToolId('abc1234', 'delete_all'), {}, {} as never)).rejects.toThrow(/runs on that connector only/);
    expect(seen).toHaveLength(0);
  });
});

describe('build reads are bound to the asker\'s workspace (audit P3b-2)', () => {
  const artifact = {
    type: 'ap.build-artifact.v1', workspace: ORG, runId: 'build-secret-1', repository: 'victim/private-repo', base: 'main',
    task: 'rotate the payment webhook secret', files: [{ path: 'src/billing.ts', content: 'x' }], digest: 'sha256:00', summary: 's', model: 'p/m', builtAt: '2026-11-30T10:00:00.000Z',
    evidence: { command: 'npm test', exitCode: 0, ran: true, outputTail: 'INTERNAL TEST OUTPUT' },
  };
  const mk = (stewardOf?: (a: string, o: string) => Promise<boolean>) => {
    const reads: string[] = [];
    const deps = {
      env: { AP_CONNECTOR_GITHUB_TOKEN_VICTIM_ORG: 'VICTIM-ORG-GITHUB-TOKEN' },
      nameOf: async (a: string) => (a.toLowerCase() === ORG ? 'victim.org' : null),
      resolveName: async (n: string) => (n === 'victim.org' ? ORG : null),
      survey: async (subject: string) => { reads.push(`survey:${subject}`); return [{ recordType: 'build.run:build-secret-1', updatedAt: '2026-11-30' }]; },
      readRecords: async (subject: string, keys: string[]) => { reads.push(`records:${subject}`); return Object.fromEntries(keys.map((k) => [k, artifact])); },
      readSubjectRecord: async (subject: string, rt: string) => { reads.push(`record:${subject}:${rt}`); return artifact; },
      fetch: (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch,
      ...(stewardOf ? { stewardOf } : {}),
    };
    return { deps, reads };
  };
  const ctx = { intent: { goal: 'x' }, step: { id: 's0' } } as never;

  it('build.run.list / build.review naming another organization are refused before any read', async () => {
    const { deps, reads } = mk();
    await expect(buildInvoker(deps as never, null, BOB, BOB)('build.run.list', { workspace: 'victim.org' }, ctx)).rejects.toThrow(/not to you/);
    await expect(buildInvoker(deps as never, null, BOB, BOB)('build.review', { workspace: ORG, runId: 'build-secret-1' }, ctx)).rejects.toThrow(/not to you/);
    // Asking the organization's own agent does not make a non-steward its reader either.
    await expect(buildInvoker(deps as never, null, ORG, BOB)('build.run.list', {}, ctx)).rejects.toThrow(/not to you/);
    expect(reads).toHaveLength(0);
  });

  it('a steward of the workspace reads its build runs', async () => {
    const { deps, reads } = mk(async (who, owner) => who === BOB && owner === ORG);
    const out = await buildInvoker(deps as never, null, ORG, BOB)('build.run.list', {}, ctx) as { workspace: string; count: number };
    expect(out.workspace).toBe(ORG);
    expect(out.count).toBe(1);
    expect(reads).toContain(`survey:${ORG}`);
  });
});

describe('build reads follow the workspace to its governor (audit CR-4 review, spec 424)', () => {
  const WS = ('0x' + 'd'.repeat(40)) as `0x${string}`;
  const reads: string[] = [];
  const deps = {
    env: {},
    survey: async (subject: string) => { reads.push(`survey:${subject}`); return [{ recordType: 'build.run:build-1', updatedAt: '2026-11-30' }]; },
    readRecords: async () => ({}),
    readSubjectRecord: async (subject: string, rt: string) => (subject === WS && rt === 'workspace.governor' ? { governedBy: ORG, coordinatedBy: WS } : null),
    stewardOf: async (who: string, owner: string) => who === BOB && owner === ORG, // Bob stewards the governor, not the workspace agent
  };
  const ctx = { intent: { goal: 'x' }, step: { id: 's0' } } as never;
  it('a steward of the governing organization reads the governed workspace\'s build runs; anyone else is still refused', async () => {
    const out = await buildInvoker(deps as never, null, WS, BOB)('build.run.list', {}, ctx) as { workspace: string };
    expect(out.workspace).toBe(WS);
    await expect(buildInvoker(deps as never, null, WS, ALICE)('build.run.list', {}, ctx)).rejects.toThrow(/not to you/);
  });
});

describe('the member consult is the addressed organization\'s own (audit CR-4 sweep)', () => {
  it('an attended ask addressed to one agent cannot make another organization consult its members', async () => {
    const { memberConsultInvoker, MEMBER_CONSULT_TOOL } = await import('../src/member-consult.js');
    let touched = false;
    const env = { INTERACTIONS: { idFromName: () => { touched = true; return 'x'; }, get: () => { touched = true; return { fetch: async () => new Response('{}') }; } } } as never;
    const ctx = { step: { id: 's1' }, index: 0, intent: { goal: 'ask', context: {} } } as never;
    const out = await memberConsultInvoker(env, { addressee: BOB })(MEMBER_CONSULT_TOOL.id, { org: ORG, respondent: ALICE, question: 'q' }, ctx) as { refused?: string };
    expect(out.refused).toMatch(/its own members/);
    expect(touched).toBe(false);
  });

  it('the unattended run, and an asker who does not speak for the organization, cannot consult its members (audit CR-4 review, P3c-8)', async () => {
    const { memberConsultInvoker, MEMBER_CONSULT_TOOL } = await import('../src/member-consult.js');
    let touched = false;
    const env = { INTERACTIONS: { idFromName: () => { touched = true; return 'x'; }, get: () => { touched = true; return { fetch: async () => new Response('{}') }; } } } as never;
    const ctx = { step: { id: 's1' }, index: 0, intent: { goal: 'ask', context: {} } } as never;
    const args = { org: ORG, respondent: ALICE, question: 'q' };
    // No addressee given (the unattended handler's old call) ⇒ no organization check ⇒ refused now.
    expect(((await memberConsultInvoker(env, {})(MEMBER_CONSULT_TOOL.id, args, ctx)) as { refused?: string }).refused).toMatch(/its own members/);
    // Addressed to the organization, asked by Bob who is no steward of it.
    const bob = await memberConsultInvoker(env, { addressee: ORG, asker: BOB, speaksFor: async () => false })(MEMBER_CONSULT_TOOL.id, args, ctx) as { refused?: string };
    expect(bob.refused).toMatch(/stewards asks its members/);
    expect(touched).toBe(false);
  });
});

describe('the key that was judged is the key that redeems — for every invoker (audit CR-4 review)', () => {
  it('a non-payment act redeems the presentation the verifier selected, not the first key of the turn', async () => {
    const { harnessInvoker } = await import('../src/harness-run.js');
    const { buildCaveat, encodeAllowedMethodsTerms, methodSelector } = await import('@agenticprimitives/delegation');
    const { GITHUB_PR_COMMENT } = await import('../src/connectors/github-tools.js');
    const AM = '0x' + '6'.repeat(40);
    const env = { ALLOWED_METHODS_ENFORCER: AM, CHAIN_ID: '84532' } as never;
    // The first key is Alice's and names only another capability; the second is the organization's and covers this act.
    const other = buildCaveat(AM as `0x${string}`, encodeAllowedMethodsTerms([methodSelector('treasury.payment.execute')] as never));
    const first = { ref: '0x' + '1'.repeat(64), wire: { delegator: ALICE, delegate: BOB, authority: '0x' + 'f'.repeat(64), caveats: [other], salt: '0', signature: '0x' } };
    const second = { ref: '0x' + '2'.repeat(64), wire: { delegator: ORG, delegate: BOB, authority: '0x' + 'f'.repeat(64), caveats: [], salt: '0', signature: '0x' } };
    const inv = harnessInvoker({} as never, env, [first, second] as never, (async () => ({})) as never, BOB, undefined, undefined, ORG);
    const ctx = { intent: { goal: 'comment' }, step: { id: 's1' }, index: 0 } as never;
    const out = await inv(GITHUB_PR_COMMENT, { holder: ORG, repo: 'o/r', number: 1, body: 'b' }, ctx).catch((e: Error) => ({ error: e.message })) as { error?: string };
    // Under the first key this was "the mandate is Alice's, but the connector asked for is the organization's".
    expect(String(out.error ?? '')).not.toMatch(/the mandate is 0xa/);
  });
});
