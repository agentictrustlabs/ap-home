// Spec 448 §0 / §D — an organization's storage grant that lacks a scope the Home now issues (the steward-managed record
// families) is re-issued with NO manual step for a demo persona stewarding a demo organization — from the persona's own
// session (the steward's page load) and from a session acting AS the organization. In-process end to end: the REAL
// demo-signin and persona-sign routes, the REAL client ceremony (`activateInteractionsIfNeeded` / `signHashFor` /
// `isDemoCustodyHome`), the account's ERC-1271 rule on an in-memory chain; the runtime's organization object is a stub
// that reports which scopes its grant holds and records what is stored.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair } from '@agenticprimitives/connect';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { decodeVaultRecordScopeTerms, hashDelegation } from '@agenticprimitives/delegation';
import { FakeChain } from '../../server/_lib/fake-chain.test-support';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {} }));

const { onRequestPost: demoSignin } = await import('../../server/connect/demo-accounts');
const { onRequestPost: personaSign } = await import('../../server/connect/persona-sign');
const { activateInteractionsIfNeeded, refreshStewardedGrantCoverage } = await import('./onboarding');
const { interactionsGrantResources } = await import('../lib/grant-coverage');
const { MCP_SERVER_ID, INTERACTIONS_SERVICE_SA } = await import('../lib/inbox-delivery');
const { CHAIN_ID, CONTRACTS } = await import('../lib/chain');

const NATHAN = '0x1111111111111111111111111111111111111111';
const NATHAN_KEY = `0x${'a7'.repeat(32)}` as Hex;
const ORG = '0x3333333333333333333333333333333333333333';
const STRANGER = '0x9999999999999999999999999999999999999999';

let env: Record<string, unknown>;
let chain: FakeChain;
let stored: Array<{ org: string; body: { delegation: { delegator: string; delegate: string; authority: string; caveats: { enforcer: string; terms: Hex }[]; salt: string; signature: Hex } } }>;
const ISSUED = interactionsGrantResources(MCP_SERVER_ID);
// The scope the stored grant predates — the steward-managed profile family once the shared scopes carry it.
const NEW_SCOPE = ISSUED.includes('vault:org.profile') ? 'vault:org.profile' : ISSUED[ISSUED.length - 1]!;

function makeKV() {
  const m = new Map<string, string>();
  return { async get(k: string) { return m.get(k) ?? null; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); }, async list() { return { keys: [], list_complete: true }; } };
}
beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  env = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)), BROKER_KID: 'k', DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://chain.test', ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true', DEMO_PERSONA_SYSTEM_SIGNING: 'true',
    DEMO_PERSONA_KEYS: JSON.stringify({ nathan: { sa: NATHAN, eoaPrivateKey: NATHAN_KEY, name: 'Nathan' } }), AUTH_CODES: makeKV(),
  };
});
beforeEach(() => {
  stored = [];
  chain = new FakeChain();
  chain.account(NATHAN, { custodians: [privateKeyToAccount(NATHAN_KEY).address] });
  chain.account(ORG, { custodians: [privateKeyToAccount(NATHAN_KEY).address] });
  chain.account(STRANGER, { custodians: ['0x7777777777777777777777777777777777777777'] });
  chain.install({ other: async (url, init) => {
    if (url === '/connect/persona-sign') return personaSign({ request: new Request('https://home.test/connect/persona-sign', { method: 'POST', headers: init?.headers as HeadersInit, body: init?.body as BodyInit }), env } as never);
    const m = url.match(/^\/a2a\/interactions\/(0x[0-9a-f]{40})\/(status|grant)$/);
    if (m?.[2] === 'status') return new Response(JSON.stringify({ granted: true, current: true, leafLive: true, recordScopes: ISSUED.filter((r) => r !== NEW_SCOPE) }));
    if (m?.[2] === 'grant') { stored.push({ org: m[1]!, body: JSON.parse(String(init?.body)) }); return new Response(JSON.stringify({ ok: true })); }
    if (url.endsWith('/agent/interactions-session-key')) return new Response(JSON.stringify({ ok: false }));
    return new Response('{}', { status: 404 });
  } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const signIn = async (as?: string) => {
  const r = await demoSignin({ request: new Request('https://home.test/connect/demo-signin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: 'nathan', client_id: 'coach-assist-ws', ...(as ? { as } : {}) }) }), env } as never);
  return ((await r.json()) as { homeSession: string }).homeSession;
};
const scopesOf = (w: (typeof stored)[number]['body']['delegation']) => w.caveats.flatMap((c) => { try { return decodeVaultRecordScopeTerms(c.terms).flatMap((g) => g.resources); } catch { return []; } });
const validAt = async (account: string, w: (typeof stored)[number]['body']['delegation']) =>
  (chain as unknown as { validSig: (a: unknown, h: Hex, s: Hex) => Promise<boolean> }).validSig(chain.accounts.get(account)!, hashDelegation({ ...w, salt: BigInt(w.salt) } as never, CHAIN_ID, CONTRACTS.delegationManager as Address), w.signature);

describe('a demo persona\'s stewarded organization gets its grant re-issued with no manual step (spec 448 §0 / §D)', () => {
  it('from the persona\'s own session: the page-load coverage refresh re-issues the organization\'s grant, signed by its custodian', async () => {
    expect(INTERACTIONS_SERVICE_SA).toMatch(/^0x/);
    const token = await signIn();
    const { isDemoCustodyHome } = await import('../lib/persona-custody');
    const promptless = await isDemoCustodyHome(token);
    expect(promptless).toBe(true);
    const r = await refreshStewardedGrantCoverage({ token, via: 'wallet', promptless, list: async () => [{ agent: ORG, kind: 'org', relationship: 'steward' }, { agent: STRANGER, kind: 'org', relationship: 'member' }] });
    expect(r).toEqual({ checked: [ORG], failed: [] });
    expect(stored.map((s) => s.org)).toEqual([ORG]);
    const w = stored[0]!.body.delegation;
    expect(w.delegator.toLowerCase()).toBe(ORG);
    expect(scopesOf(w)).toContain(NEW_SCOPE);
    expect(await validAt(ORG, w)).toBe(true);
  });

  it('acting AS the organization: the session\'s own coverage check re-issues it silently (persona-sign signs for the organization)', async () => {
    const token = await signIn(ORG);
    const r = await activateInteractionsIfNeeded(ORG as Address, 'wallet', { token });
    expect(r.ok).toBe(true);
    expect(stored).toHaveLength(1);
    expect(scopesOf(stored[0]!.body.delegation)).toContain(NEW_SCOPE);
    expect(await validAt(ORG, stored[0]!.body.delegation)).toBe(true);
    expect((stored[0]!.body as { session?: string }).session).toBe(token);
  });

  it('a grant that already covers every scope is not re-signed', async () => {
    chain.install({ other: async (url, init) => {
      if (url.endsWith('/status')) return new Response(JSON.stringify({ granted: true, current: true, leafLive: true, recordScopes: ISSUED }));
      if (url.endsWith('/grant')) { stored.push({ org: '', body: JSON.parse(String(init?.body)) }); return new Response(JSON.stringify({ ok: true })); }
      return new Response('{}');
    } });
    await refreshStewardedGrantCoverage({ token: 't', via: 'wallet', promptless: true, list: async () => [{ agent: ORG, kind: 'org', relationship: 'steward' }] });
    expect(stored).toEqual([]);
  });

  it('a device-credential steward (not promptless) is not prompted on a page load', async () => {
    const list = vi.fn();
    expect(await refreshStewardedGrantCoverage({ token: 't', via: 'passkey', promptless: false, list })).toEqual({ checked: [], failed: [] });
    expect(list).not.toHaveBeenCalled();
  });
});
