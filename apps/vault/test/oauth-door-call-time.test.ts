// The OAuth door re-asks the principal's authority at CALL time (audit P1-7; ADR-0041). The bearer is an envelope: what
// authorized it is the principal's control proof at mint. When the principal's account no longer accepts that signature
// (a recovery retired the credential that made it), every call on a bearer minted from it is refused — the profile
// tools included — instead of serving on the bearer alone until it expires.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const PRINCIPAL = '0x1111111111111111111111111111111111111111';
const AUD = 'https://mcp.example.test/mcp';
const store = new Map<string, unknown>();
vi.mock('../src/vault-key', async (orig) => ({
  ...(await orig<object>()),
  resolvePersonVault: async (_env: unknown, owner: string) => ({
    authorization: {}, binding: {},
    vault: {
      async write({ resource, data }: { resource: string; data: unknown }) { store.set(`${owner.toLowerCase()}|${resource}`, data); },
      async read({ resource }: { resource: string }) { const d = store.get(`${owner.toLowerCase()}|${resource}`); return d === undefined ? null : { data: d }; },
    },
  }),
}));

let accepts = true;
beforeEach(() => {
  store.clear(); accepts = true;
  vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? '{}');
    // aims-w2 H4: a signer's class is read first (a contract), then ITS OWN isValidSignature answers (selector 0x1626ba7e).
    const one = (q: { id: number; method: string; params?: Array<{ data?: string }> }) => ({ jsonrpc: '2.0', id: q.id, result: q.method === 'eth_chainId' ? '0x863c' : q.method === 'eth_getCode' ? '0x6001' : q.params?.[0]?.data?.startsWith('0x1626ba7e') ? (accepts ? '0x1626ba7e' : '0xffffffff') + '00'.repeat(28) : '0x' + (accepts ? '1' : '0').padStart(64, '0') });
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => vi.unstubAllGlobals());

const env = { OAUTH_SIGNING_SECRET: 'oauth-secret-value', DEMO_OAUTH_MINT_ENABLED: 'true', MCP_AUDIENCE: AUD, RPC_URL: 'https://rpc.example.test', CHAIN_ID: '34348', UNIVERSAL_SIGNATURE_VALIDATOR: '0x00000000000000000000000000000000000000f1', DB: { prepare: () => ({ bind: () => ({ run: async () => ({ success: true, meta: { changes: 1 } }), first: async () => null, all: async () => ({ results: [] }) }) }) } } as never;
async function app() { vi.resetModules(); return (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> }; }

describe('the OAuth door verifies the principal\'s authority at call time (audit P1-7)', () => {
  it.each(['get_impact_profile', 'set_impact_profile', 'get_pii'])('%s is refused once the principal no longer accepts the mint\'s signature (audit P1-7)', async (tool) => {
    const a = await app();
    const minted = await a.fetch(new Request('https://mcp.example.test/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ principal: PRINCIPAL, issued_at: Math.floor(Date.now() / 1000), principal_proof: '0xabcd' }) }), env);
    const { access_token } = (await minted.json()) as { access_token: string };
    expect(access_token).toBeTruthy();
    const call = () => a.fetch(new Request('https://mcp.example.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` }, body: JSON.stringify({ tool, args: { data: { x: 1 } } }) }), env);
    expect((await call()).status).not.toBe(401); // while the chain accepts it, the door proceeds to the vault's own gates
    accepts = false; // a recovery retired the credential that signed the mint
    const r = await call();
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate') ?? '').toMatch(/grant_authority_withdrawn/);
  });
});
