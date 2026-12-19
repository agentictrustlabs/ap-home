// The runtime never turns a copy of someone's delegation into a vault token (audit CR-3 / P2-runtime-http-1;
// spec 448 rule 2). `callMcpToolWithProof` signs only for a delegation whose delegate is this runtime's own session
// key AND whose delegator is the verified caller; `/agent-cards/:op` and `/intent` take no request-supplied grant; the
// `/mcp/*` routes no longer accept a bare `{delegation, requester}` body: the delegate presents its own token.
import { describe, it, expect, afterEach } from 'vitest';
import { withRealAudit, realChainEnv } from './helpers/audit-store.js';
import app, { callMcpToolWithProof, interactionsSessionAccount } from '../src/index.js';

const SESSION_KEY = `0x${'5a'.repeat(32)}`;
const PRINCIPAL = '0x3D653CbAB0C99B1513439758eb2eAc2039caa6E1';
const ORIGIN = 'https://app.example.test';
const CSRF_SECRET = 'ab'.repeat(32);
afterEach(() => { delete process.env.CSRF_SECRET; });

function wire(delegate: string) {
  return {
    delegator: PRINCIPAL,
    delegate,
    authority: `0x${'ff'.repeat(32)}`,
    caveats: [],
    salt: '7',
    signature: `0x${'ab'.repeat(65)}`,
  } as never;
}

function envWithVault(seen: Request[]) {
  return withRealAudit({
    CHAIN_ID: '34348',
    RPC_URL: 'http://rpc.invalid',
    A2A_INTERACTIONS_SESSION_PRIVATE_KEY: SESSION_KEY,
    A2A_MAC_SECRET: '11'.repeat(32),
    ALLOWED_ORIGINS: ORIGIN,
    CSRF_SECRET,
    SEPARATION_OF_DUTIES: 'off',
    AGENT_NAME_REGISTRY: '0x8888888888888888888888888888888888888888',
    MCP: { fetch: async (r: Request) => { seen.push(r); return new Response(JSON.stringify({ ok: true, data: null, records: [] }), { status: 200 }); } },
  }) as never;
}
const runtimeKey = async () => String((await interactionsSessionAccount(envWithVault([]))).address);

/** A browser-shaped POST that clears the CSRF gate, so a refusal can only come from the route itself. */
async function csrfPost(path: string, env: never, body: unknown): Promise<Response> {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), env);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }), env);
}

describe('the runtime presents only its own delegations, for the caller that issued them (audit CR-3)', () => {
  it('refuses to sign for a delegation whose delegate is not its session key — nothing reaches the vault (audit CR-3)', async () => {
    const seen: Request[] = [];
    const r = await callMcpToolWithProof({ env: envWithVault(seen), toolName: 'get_vault_record', delegation: wire('0x00000000000000000000000000000000000000b2'), toolArgs: { recordType: 'notes' }, caller: PRINCIPAL });
    expect(r.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('refuses a grant addressed to this runtime when the caller is not the party that issued it (audit CR-3)', async () => {
    const seen: Request[] = [];
    const key = await runtimeKey();
    for (const caller of [undefined, '0x00000000000000000000000000000000000000c3' as const]) {
      const r = await callMcpToolWithProof({ env: envWithVault(seen), toolName: 'get_vault_record', delegation: wire(key), toolArgs: { recordType: 'notes' }, ...(caller ? { caller } : {}) });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error?: string }).error).toBe('not_the_callers_grant');
    }
    expect(seen).toHaveLength(0);
  });

  it('signs for a grant addressed to its own session key when the verified caller issued it (direct form)', async () => {
    const seen: Request[] = [];
    const env = envWithVault(seen);
    const r = await callMcpToolWithProof({ env, toolName: 'get_vault_record', delegation: wire(await runtimeKey()), toolArgs: { recordType: 'notes' }, caller: PRINCIPAL });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    const body = (await seen[0]!.json()) as { token: string };
    const claims = JSON.parse(Buffer.from(body.token.split('.')[0]!, 'base64url').toString()) as { sessionKeyAddress: string; delegation: { delegate: string } };
    expect(claims.sessionKeyAddress.toLowerCase()).toBe(claims.delegation.delegate.toLowerCase());
  });

  it('requires a durable service authorization row before forwarding a vault call, including a retry', async () => {
    const seen: Request[] = [];
    const audit = await realChainEnv();
    const env = Object.assign(envWithVault(seen), audit.env);
    const delegation = wire(await runtimeKey());
    const call = () => callMcpToolWithProof({
      env, toolName: 'get_vault_record', delegation, toolArgs: { recordType: 'notes' }, caller: PRINCIPAL,
    });
    expect((await call()).status).toBe(200);
    expect(audit.actions()).toContain('mcp-runtime.service-mac.issue');
    audit.d.sqlite.exec(`CREATE TRIGGER refuse_issue BEFORE INSERT ON audit_events
        WHEN NEW.action='mcp-runtime.service-mac.issue' BEGIN SELECT RAISE(ABORT, 'unavailable'); END;`);
    await expect(call()).rejects.toThrow('required runtime audit');
    expect(seen).toHaveLength(1);
  });

  it('/agent-cards/:op mints nothing for a copy of a grant addressed to this runtime, with no session (audit CR-3, the reviewer\'s case)', async () => {
    const seen: Request[] = [];
    const key = await runtimeKey();
    const r = await csrfPost('/agent-cards/card.list', envWithVault(seen), { delegation: wire(key), requester: key, args: {} });
    expect(seen).toHaveLength(0);
    expect(r.status).toBe(400);
  });

  it('/intent refuses a request-supplied {delegation, requester} — nothing reaches the vault (audit CR-3)', async () => {
    const seen: Request[] = [];
    const key = await runtimeKey();
    const r = await csrfPost('/intent', envWithVault(seen), { goal: 'read my profile', delegation: wire(key), requester: key });
    expect(seen).toHaveLength(0);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error?: string }).error).toBe('token_required');
  });

  it.each(['/mcp/vault/get', '/mcp/vault/set', '/mcp/vault/list', '/mcp/vault/get-many', '/mcp/entitlement/group', '/mcp/entitlement/issue', '/mcp/entitlement/revoke', '/mcp/entitlement/list', '/mcp/entitled/get', '/mcp/person/pii', '/mcp/org/sensitive'])(
    '%s refuses a bare {delegation, requester} body past the CSRF gate, with token_required (audit CR-3)',
    async (path) => {
      const seen: Request[] = [];
      const key = await runtimeKey();
      const r = await csrfPost(path, envWithVault(seen), { delegation: wire(key), requester: key, recordType: 'notes', recordTypes: ['notes'], data: 1, groupId: 'g', id: 'x', subject: '0x00000000000000000000000000000000000000c3', owner: '0x00000000000000000000000000000000000000c3' });
      expect(seen).toHaveLength(0);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error?: string }).error).toBe('token_required');
    },
  );

  it('/mcp/entitlement/issue carries subjectGroupOwner to the vault (audit H-11)', async () => {
    const seen: Request[] = [];
    const owner = '0x00000000000000000000000000000000000000d4';
    const r = await csrfPost('/mcp/entitlement/issue', envWithVault(seen), { token: 'a.b', recordType: 'notes', subjectGroup: 'urn:g', subjectGroupOwner: owner });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    const fwd = (await seen[0]!.json()) as { args?: { subjectGroupOwner?: string } };
    expect(fwd.args?.subjectGroupOwner).toBe(owner);
  });
});
