// The runtime never turns a copy of someone's delegation into a vault token (audit CR-3 / P2-runtime-http-1;
// spec 448 rule 2). `callMcpToolWithProof` signs only for a delegation whose delegate is this runtime's own session
// key, and the `/mcp/*` routes no longer accept a bare `{delegation, requester}` body: the delegate presents its own
// delegate-signed token, which is forwarded and verified by the vault.
import { describe, it, expect } from 'vitest';
import app, { callMcpToolWithProof } from '../src/index.js';

const SESSION_KEY = `0x${'5a'.repeat(32)}`;

function wire(delegate: string) {
  return {
    delegator: '0x3D653CbAB0C99B1513439758eb2eAc2039caa6E1',
    delegate,
    authority: `0x${'ff'.repeat(32)}`,
    caveats: [],
    salt: '7',
    signature: `0x${'ab'.repeat(65)}`,
  } as never;
}

function envWithVault(seen: Request[]) {
  return {
    CHAIN_ID: '34348',
    RPC_URL: 'http://rpc.invalid',
    A2A_INTERACTIONS_SESSION_PRIVATE_KEY: SESSION_KEY,
    A2A_MAC_SECRET: '11'.repeat(32),
    MCP: { fetch: async (r: Request) => { seen.push(r); return new Response(JSON.stringify({ ok: true }), { status: 200 }); } },
  } as never;
}

describe('the runtime presents only its own delegations (audit CR-3)', () => {
  it('refuses to sign for a delegation whose delegate is not its session key — nothing reaches the vault (audit CR-3)', async () => {
    const seen: Request[] = [];
    const r = await callMcpToolWithProof({ env: envWithVault(seen), toolName: 'get_vault_record', delegation: wire('0x00000000000000000000000000000000000000b2'), toolArgs: { recordType: 'notes' } });
    expect(r.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('signs for a delegation issued to its own session key, as the delegate (direct form)', async () => {
    const { interactionsSessionAccount } = await import('../src/index.js');
    const seen: Request[] = [];
    const env = envWithVault(seen);
    const signer = await interactionsSessionAccount(env);
    const r = await callMcpToolWithProof({ env, toolName: 'get_vault_record', delegation: wire(signer.address), toolArgs: { recordType: 'notes' } });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    const body = (await seen[0]!.json()) as { token: string; enforceBinding?: unknown };
    const claims = JSON.parse(Buffer.from(body.token.split('.')[0]!, 'base64url').toString()) as { sessionKeyAddress: string; delegation: { delegate: string } };
    expect(claims.sessionKeyAddress.toLowerCase()).toBe(claims.delegation.delegate.toLowerCase());
  });

  it.each(['/mcp/vault/get', '/mcp/vault/set', '/mcp/vault/list', '/mcp/vault/get-many', '/mcp/entitlement/group', '/mcp/entitlement/issue', '/mcp/entitled/get'])(
    '%s refuses a bare {delegation, requester} body (audit CR-3)',
    async (path) => {
      const seen: Request[] = [];
      const r = await app.fetch(new Request(`https://a2a.example.test${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delegation: wire('0x00000000000000000000000000000000000000b2'), requester: '0x00000000000000000000000000000000000000b2', recordType: 'notes', recordTypes: ['notes'], data: 1, groupId: 'g', subject: '0x00000000000000000000000000000000000000c3', owner: '0x00000000000000000000000000000000000000c3' }),
      }), envWithVault(seen));
      expect(seen).toHaveLength(0);
      expect(r.status).not.toBe(200);
    },
  );
});
