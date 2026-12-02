/**
 * Audit 2026-12-02 H-15 (P8-town-value-3) and P8-town-value-6 — the naming gate signs a ticket only for an owner the
 * SESSION's own credential custodies (a body-supplied `custodian` proves nothing: custodians are public), and only when
 * the owner's on-chain `atl:agentType` is the type the suffix names (undeclared refused). The session verifier, the
 * custody read and the type read are stubbed; the gate's own logic is real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const PERSON = '0x1111111111111111111111111111111111111111';
const VICTIM = '0x9999999999999999999999999999999999999999';
const MY_TREASURY = '0x2222222222222222222222222222222222222222';
const VICTIM_CUSTODIAN = '0x7777777777777777777777777777777777777777';

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ jwks: { keys: [] } }),
  resolveOrigin: () => 'https://home.test',
  ownIssuer: () => 'https://home.test',
}));
vi.mock('@agenticprimitives/connect', () => ({
  importJwks: async () => [],
  verifyAgentSession: async () => ({ ok: true, session: { sub: `eip155:34348:${PERSON}`, principal: { kind: 'siwe-eoa', id: '0x5555555555555555555555555555555555555555', assurance: 'onchain-confirmed', role: 'custody-grade' } } }),
}));
const custodied = new Set<string>();
vi.mock('../_lib/session-custody', () => ({
  sessionCustodies: async (_e: unknown, _s: unknown, _t: unknown, _o: unknown, account: string) => custodied.has(account.toLowerCase()),
}));
const types = new Map<string, { agentType: string | null; serviceRole: string | null; agentSubtype: string | null; agentKind: null }>();
vi.mock('@agenticprimitives/agent-naming', async (orig) => ({
  ...(await orig<typeof import('@agenticprimitives/agent-naming')>()),
  AgentNamingClient: class { async readDerivedType(a: string) { return types.get(a.toLowerCase()) ?? { agentType: null, serviceRole: null, agentSubtype: null, agentKind: null }; } },
}));

// The chain, as the audit's attacker sees it: the victim's custodian EOA IS a custodian of the victim (a public fact).
vi.mock('viem', async (orig) => ({
  ...(await orig<typeof import('viem')>()),
  createPublicClient: () => ({ readContract: async (q: { address: string; functionName: string; args: string[] }) => q.functionName === 'isCustodian' && q.address.toLowerCase() === VICTIM && q.args[0]?.toLowerCase() === VICTIM_CUSTODIAN }),
}));

import { onRequestPost } from './naming-ticket';

const env = { AUTH_CODES: { async get() { return null; }, async put() {}, async delete() {} }, NAMING_GATE_PRIVATE_KEY: `0x${'42'.repeat(32)}`, DEMO_SSO_AUD: 'demo-sso' };
const ask = (body: Record<string, unknown>) => onRequestPost({
  request: new Request('https://home.test/connect/naming-ticket', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ label: 'zqxwvlabel', payer: MY_TREASURY, ...body }) }),
  env,
} as never);

beforeEach(() => {
  custodied.clear(); types.clear();
  custodied.add(PERSON); // the session's credential custodies its own agent on chain (asked, never assumed)
  // DNS answers "no such domain" for the protecting-domain check.
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ Status: 3 }), { headers: { 'content-type': 'application/dns-json' } }));
  types.set(PERSON, { agentType: 'person', serviceRole: null, agentSubtype: null, agentKind: null });
  types.set(VICTIM, { agentType: 'person', serviceRole: null, agentSubtype: null, agentKind: null });
});

describe('the gate signs only for an owner the session custodies (audit H-15)', () => {
  it('a body-named custodian of the victim does not get a ticket naming the victim as owner', async () => {
    const r = await ask({ tld: 'me', owner: VICTIM, custodian: { kind: 'eoa', address: VICTIM_CUSTODIAN } });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string; ticket?: unknown }).ticket).toBeUndefined();
  });
  it('the person\'s own agent, and an agent her session credential custodies, get a ticket', async () => {
    expect((await ask({ tld: 'me', owner: PERSON })).status).toBe(200);
    custodied.add(VICTIM);
    expect((await ask({ tld: 'me', owner: VICTIM })).status).toBe(200);
  });
});

describe('the suffix names the owner\'s declared type (audit P8-town-value-6)', () => {
  it('a person may not buy a .treasury or .org name', async () => {
    for (const tld of ['treasury', 'org']) {
      const r = await ask({ tld, owner: PERSON });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe('type_mismatch');
    }
  });
  it('an undeclared type is refused for a ticket and only flagged on a preview', async () => {
    types.set(PERSON, { agentType: null, serviceRole: null, agentSubtype: null, agentKind: null });
    const r = await ask({ tld: 'me', owner: PERSON });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe('type_undeclared');
    const p = await ask({ tld: 'me', owner: PERSON, preview: true });
    expect(p.status).toBe(200);
    expect(((await p.json()) as { declare?: boolean }).declare).toBe(true);
  });
  it('a treasury buys a .treasury name', async () => {
    types.set(MY_TREASURY, { agentType: 'treasury', serviceRole: null, agentSubtype: null, agentKind: null });
    custodied.add(MY_TREASURY);
    expect((await ask({ tld: 'treasury', owner: MY_TREASURY })).status).toBe(200);
  });
});
