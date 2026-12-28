// THE GRANT STORE AGAINST THE GRANTS THE PRODUCT ACTUALLY BUILDS (audit P3-6; the live defect after the first spec 448
// rollout, 2026-12-02). The P3-6 store check required read+write on every REQUIRED_SCOPES resource in one group, and its
// tests built their wires by hand to match. The canonical interactions grant (`@agenticprimitives/fabric/interactions`)
// gives `vault:message.body:dm:*` READ only, so the runtime refused every grant the Home built — live, a verified
// re-issue for an organization answered `409 this wire does not carry the interactions scope set`.
//
// Here every wire comes from a REAL builder: the Home's `lib/delegation.ts` (the enable ceremony, the scope-offer
// re-issue, the sign-up's approved-hash planes, the delivery grant) and the runtime's `buildGenesisPlanes`. The Home's
// own ceremonies (`acceptScopeReissue` — the B1 offer; `refreshStewardedGrantCoverage` — the silent re-issue for
// promptless homes) run unchanged, their `/a2a/interactions/...` calls routed into a REAL InteractionsDO. What is faked
// is only the chain: ERC-1271 accepts a signature that recovers to the account's key, or a 0x03 wire whose digest the
// account approved; `hasPasskey` names the steward's passkey as a custodian of the organization.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { recoverAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { buildVaultRecordScopeCaveat, buildCaveat, encodeTimestampTerms, encodeValueTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { INTERACTIONS_GRANT_CORE_SCOPES, interactionsGrantScopes } from '@agenticprimitives/fabric/interactions';
import { INTERACTIONS_APP_SCOPES, INTERACTIONS_GRANT_SCOPES, APP_STEWARD_RECORD_SCOPES, ENTITLEMENT_ADMIN_SCOPE, groupsMeetRequirement, scopeRequirement } from '@ap-home/shared';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES, INTERACTIONS_STORE_REQUIREMENT, DELIVERY_STORE_REQUIREMENT } from '../src/interactions-do.js';
import { buildGenesisPlanes } from '../src/genesis-planes.js';
import { withRealAudit } from './helpers/audit-store.js';

const KEY = privateKeyToAccount(`0x${'4c'.repeat(32)}`);
const PASSKEY = `0x${'5a'.repeat(32)}` as Hex;

vi.mock('../../home/src/csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {}, resetCsrf: () => {} }));
vi.mock('../../home/src/connect-client', async (orig) => ({
  ...(await orig<object>()),
  // The steward's device prompt: a signature the organization's ERC-1271 (below) accepts as its custodian's.
  passkeySignHash: async (h: Hex) => KEY.sign({ hash: h }),
}));

const H = await import('../../home/src/lib/delegation');
const { CHAIN_ID, CONTRACTS } = await import('../../home/src/lib/chain');
const { INTERACTIONS_SERVICE_SA, MCP_SERVER_ID } = await import('../../home/src/lib/inbox-delivery');
const { acceptScopeReissue } = await import('../../home/src/home/grant-scope-offer');
const { refreshStewardedGrantCoverage } = await import('../../home/src/home/onboarding');
const { interactionsGrantResources } = await import('../../home/src/lib/grant-coverage');

const PERSON = '0x1111111111111111111111111111111111111111' as Address;
const ORG = '0x3333333333333333333333333333333333333333' as Address;
const SVC = INTERACTIONS_SERVICE_SA as Address;
const SESSION_KEY = '0x7777777777777777777777777777777777777777' as Address;
const ISS = 'https://home.example.test'; const KID = 'k1';

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
/** A custody-grade passkey Home session of `sub`, naming the steward's passkey. */
async function session(sub: string) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN_ID}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: PASSKEY, assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}

/** A real InteractionsDO for `principal`, on a chain where `KEY` signs for it and `PASSKEY` custodies it. */
function object(principal: Address, approved = new Set<string>()) {
  const store = new Map<string, unknown>();
  const deps: InteractionsDeps = {
    async erc1271(account, digest, signature) {
      if (account.toLowerCase() !== principal.toLowerCase()) return false;
      if (signature === '0x03') return approved.has(digest.toLowerCase());
      try { return (await recoverAddress({ hash: digest, signature })).toLowerCase() === KEY.address.toLowerCase(); } catch { return false; }
    },
    async isRevoked() { return false; },
    async isCustodian() { return false; },
    async hasPasskey(account, digest) { return account.toLowerCase() === principal.toLowerCase() && digest.toLowerCase() === PASSKEY.toLowerCase(); },
    async sessionKeyAddress() { return SESSION_KEY; },
  };
  const dobj = new InteractionsDO(
    { id: { name: principal }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    withRealAudit({
      RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN_ID), DELEGATION_MANAGER: CONTRACTS.delegationManager,
      TIMESTAMP_ENFORCER: CONTRACTS.timestampEnforcer, VALUE_ENFORCER: CONTRACTS.valueEnforcer,
      INTERACTIONS_SERVICE_SA: SVC, VAULT_SERVER_ID: MCP_SERVER_ID,
      BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso',
    }) as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
  );
  const post = async (op: string, body: Record<string, unknown>) => dobj.fetch(new Request(`https://do.test/interactions/${principal.toLowerCase()}/${op}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  const status = async () => (await (await dobj.fetch(new Request(`https://do.test/interactions/${principal.toLowerCase()}/status`, { method: 'POST', body: '{}' }))).json()) as { granted?: boolean; recordScopes?: string[] };
  return { store, post, status, dobj };
}

let restore: () => void;
let route: ((url: string, init?: RequestInit) => Promise<Response> | null) | null = null;
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/jwks')) return new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } });
    // Before an account signs, the Home asks the chain whether it still has to move to the current contracts. These
    // accounts have no code here, so there is nothing to move.
    if (typeof init?.body === 'string' && init.body.includes('"eth_getCode"')) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(init.body) as { id: number }).id, result: '0x' }), { headers: { 'content-type': 'application/json' } });
    }
    const r = route?.(url, init);
    if (r) return r;
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  }) as typeof fetch;
  restore = () => { globalThis.fetch = original; route = null; };
});
afterEach(() => restore());

const wireOf = (d: Delegation) => H.toWire(d);

describe('the requirement is read from the canonical grant, not written beside it (2026-12-02 rollout defect)', () => {
  it('every REQUIRED_SCOPES resource is one the canonical grant names, with the access the canonical grant gives it', () => {
    for (const r of INTERACTIONS_STORE_REQUIREMENT) expect(r.ops.length, `${r.resource} is in no canonical group`).toBeGreaterThan(0);
    // DM bodies are READ-only on the interactions grant (spec 322 W3f) — the access the store must not exceed.
    expect(INTERACTIONS_STORE_REQUIREMENT.find((r) => r.resource === 'vault:message.body:dm:*')?.ops).toEqual(['read']);
    expect(INTERACTIONS_STORE_REQUIREMENT.map((r) => r.resource)).toEqual([...REQUIRED_SCOPES]);
    for (const r of DELIVERY_STORE_REQUIREMENT) expect(r.ops).toEqual(['write']);
  });
  it('a grant meets the requirement in whatever grouping it carries the access, and not below it', () => {
    const req = scopeRequirement([{ resources: ['vault:a', 'vault:b'], ops: ['read', 'write'] }, { resources: ['vault:c'], ops: ['read'] }], ['vault:a', 'vault:c']);
    expect(groupsMeetRequirement([{ resources: ['vault:a'], ops: ['read'] }, { resources: ['vault:a', 'vault:c'], ops: ['write', 'read'] }], req)).toBe(true);
    expect(groupsMeetRequirement([{ resources: ['vault:a'], ops: ['read'] }, { resources: ['vault:c'], ops: ['read'] }], req)).toBe(false);
    expect(groupsMeetRequirement([{ resources: ['vault:a'], ops: ['read', 'write'] }], req)).toBe(false);
    // A resource the canonical definition never names has no access to require: nothing meets it.
    expect(groupsMeetRequirement([{ resources: ['vault:z'], ops: ['read', 'write', 'delete'] }], scopeRequirement([], ['vault:z']))).toBe(false);
  });
  it('the canonical composition is exactly what the package builder emits for this product', () => {
    expect(interactionsGrantScopes('demo-mcp', INTERACTIONS_APP_SCOPES).map(({ resources, ops }) => ({ resources, ops })))
      .toEqual(INTERACTIONS_GRANT_SCOPES.map((g) => ({ resources: [...g.resources], ops: [...g.ops] })));
    expect(INTERACTIONS_GRANT_SCOPES.slice(0, INTERACTIONS_GRANT_CORE_SCOPES.length)).toEqual([...INTERACTIONS_GRANT_CORE_SCOPES]);
  });
});

describe('a grant the Home builds is stored (audit P3-6, real builders)', () => {
  it("the Home's enable ceremony (`issueInteractionsDelegation`), signed by the organization's custodian, is stored on the steward's session", async () => {
    const o = object(ORG);
    const d = await H.issueInteractionsDelegation(ORG, SVC, MCP_SERVER_ID, async (h) => KEY.sign({ hash: h }));
    const res = await o.post('grant', { delegation: wireOf(d), session: await session(PERSON) });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await o.status()).recordScopes).toContain('vault:org.profile');
  });
  it('a grant with session leaves is stored only when every leaf is signed by the agent and the grant stands (spec 466 L36)', async () => {
    const grant = await H.issueInteractionsDelegation(ORG, SVC, MCP_SERVER_ID, async (h) => KEY.sign({ hash: h }));
    const leaf = async (from: Address, good = true) => wireOf({ ...await H.issueInteractionsDelegation(from, SVC, MCP_SERVER_ID, async (h) => KEY.sign({ hash: good ? h : `0x${'9'.repeat(64)}` })) });
    const token = await session(PERSON);
    const cases = [
      { leaves: [await leaf(ORG), await leaf(ORG)], status: 200 },
      { leaves: [await leaf(ORG), await leaf(ORG, false)], status: 403 },
      { leaves: [await leaf(ORG), await leaf(PERSON)], status: 400 },
      { leaves: [await leaf(ORG)], revoked: true, status: 403 },
    ];
    for (const c of cases) {
      const o = object(ORG);
      if (c.revoked) (o.dobj as unknown as { deps: InteractionsDeps }).deps.isRevoked = async () => true;
      const res = await o.post('grant', { delegation: wireOf(grant), sessionLeaves: c.leaves, session: token });
      expect(res.status, await res.clone().text()).toBe(c.status);
      expect((o.store.get('state') as { sessionLeaves?: unknown[] } | undefined)?.sessionLeaves?.length ?? 0).toBe(c.status === 200 ? 2 : 0);
    }
  });
  it("the sign-up's approved-hash planes (`buildApprovedInteractionsDelegation`, `buildApprovedInboxDeliveryDelegation`) are stored", async () => {
    const approved = new Set<string>();
    const o = object(PERSON, approved);
    const ix = H.buildApprovedInteractionsDelegation(PERSON, SVC, MCP_SERVER_ID);
    const dl = H.buildApprovedInboxDeliveryDelegation(PERSON, SVC, MCP_SERVER_ID);
    approved.add(ix.digest.toLowerCase()); approved.add(dl.digest.toLowerCase());
    const token = await session(PERSON);
    const a = await o.post('grant', { delegation: wireOf(ix.delegation), session: token });
    expect(a.status, await a.clone().text()).toBe(200);
    const b = await o.post('grant.delivery.put', { delegation: wireOf(dl.delegation), session: token });
    expect(b.status, await b.clone().text()).toBe(200);
  });
  it("the Home's delivery grant signed by its credential (`issueInboxDeliveryDelegation`) is stored", async () => {
    const o = object(ORG);
    const d = await H.issueInboxDeliveryDelegation(ORG, SVC, MCP_SERVER_ID, async (h) => KEY.sign({ hash: h }));
    const res = await o.post('grant.delivery.put', { delegation: wireOf(d), session: await session(PERSON) });
    expect(res.status, await res.clone().text()).toBe(200);
  });
  it("the runtime's own genesis planes (`buildGenesisPlanes`) are stored", async () => {
    const approved = new Set<string>();
    const o = object(ORG, approved);
    const planes = buildGenesisPlanes({ DELEGATION_MANAGER: CONTRACTS.delegationManager, TIMESTAMP_ENFORCER: CONTRACTS.timestampEnforcer, VALUE_ENFORCER: CONTRACTS.valueEnforcer, CHAIN_ID, VAULT_SERVER_ID: MCP_SERVER_ID }, ORG, SVC, SVC, SESSION_KEY, { salt: 99n, validUntil: Math.floor(Date.now() / 1000) + 86_400 });
    for (const dg of planes.digests) approved.add(dg.toLowerCase());
    const token = await session(PERSON);
    const a = await o.post('grant', { delegation: wireOf(planes.interactions.wire), session: token });
    expect(a.status, await a.clone().text()).toBe(200);
    const b = await o.post('grant.delivery.put', { delegation: wireOf(planes.delivery.wire), session: token });
    expect(b.status, await b.clone().text()).toBe(200);
  });
});

// A pre-existing organization whose stored grant was signed before the steward-managed records (spec 448 §0): the package
// core with the product's extension as it stood before `org.profile` and the entitlement administration were added.
function olderGrant(): Delegation {
  const older = INTERACTIONS_APP_SCOPES.filter((g) => !g.resources.some((r) => (APP_STEWARD_RECORD_SCOPES as readonly string[]).includes(r) || r === ENTITLEMENT_ADMIN_SCOPE));
  const d: Delegation = {
    delegator: ORG, delegate: SVC, authority: ROOT_AUTHORITY,
    caveats: [buildVaultRecordScopeCaveat(interactionsGrantScopes(MCP_SERVER_ID, older)), buildCaveat(CONTRACTS.timestampEnforcer, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 86_400)), buildCaveat(CONTRACTS.valueEnforcer, encodeValueTerms(0n))],
    salt: 4242n, signature: '0x',
  };
  return d;
}

describe('a pre-existing organization whose grant lacks org.profile gets it (B1 offer and silent re-issue, real ceremonies)', () => {
  const routeTo = (o: ReturnType<typeof object>, stores: string[]) => (url: string, init?: RequestInit) => {
    if (url.startsWith('/a2a/agent/interactions-session-key')) return Promise.resolve(new Response(JSON.stringify({ ok: true, address: SESSION_KEY })));
    const m = url.match(/^\/a2a\/interactions\/(0x[0-9a-f]{40})\/([a-z.]+)$/);
    if (!m) return null;
    stores.push(m[2]!);
    return o.dobj.fetch(new Request(`https://do.test/interactions/${m[1]}/${m[2]}`, { method: init?.method ?? 'GET', body: (init?.body as string | undefined) ?? (init?.method === 'POST' ? '{}' : undefined), headers: { 'Content-Type': 'application/json' } }));
  };
  const seedOlder = (o: ReturnType<typeof object>) => {
    const d = olderGrant();
    d.signature = '0x';
    o.store.set('state', { grant: { ...H.toWire(d), signature: '0x03' } });
  };

  it('B1 — a passkey steward accepts the offer: one signature, the re-issued grant is STORED and names org.profile', async () => {
    const o = object(ORG);
    seedOlder(o);
    const before = await o.status();
    expect(before.recordScopes).not.toContain('vault:org.profile');
    const issued = interactionsGrantResources(MCP_SERVER_ID);
    const adding = issued.filter((r) => !before.recordScopes!.includes(r));
    const dropping = before.recordScopes!.filter((r) => !issued.includes(r));
    expect(adding).toContain('vault:org.profile');
    const calls: string[] = [];
    route = routeTo(o, calls);
    const r = await acceptScopeReissue({ org: ORG, via: 'passkey', adding, dropping }, await session(PERSON));
    expect(r, JSON.stringify(r)).toEqual({ ok: true });
    expect(calls).toContain('grant');
    expect((await o.status()).recordScopes).toContain('vault:org.profile');
  });

  it('the silent re-issue for a promptless steward (`refreshStewardedGrantCoverage`) stores the widened grant', async () => {
    const o = object(ORG);
    seedOlder(o);
    const calls: string[] = [];
    route = routeTo(o, calls);
    const token = await session(PERSON);
    const out = await refreshStewardedGrantCoverage({ token, via: 'passkey', promptless: true, list: async () => [{ agent: ORG, kind: 'org', relationship: 'steward' }] });
    expect(out.failed, JSON.stringify(out.failed)).toEqual([]);
    expect(out.checked).toEqual([ORG]);
    expect(calls).toContain('grant');
    const after = await o.status();
    expect(after.recordScopes).toContain('vault:org.profile');
    expect(after.recordScopes).toContain(ENTITLEMENT_ADMIN_SCOPE);
  });
});

describe('what P3-6 refuses still refuses, judged against the real grant', () => {
  const real = async (principal: Address) => wireOf(await H.issueInteractionsDelegation(principal, SVC, MCP_SERVER_ID, async (h) => KEY.sign({ hash: h })));
  const resign = async (d: Delegation) => { d.signature = await KEY.sign({ hash: hashDelegation(d, CHAIN_ID, CONTRACTS.delegationManager) }); return wireOf(d); };

  it('the real grant with ONE required resource removed is refused, and the stored grant stands', async () => {
    const o = object(ORG);
    const token = await session(PERSON);
    expect((await o.post('grant', { delegation: await real(ORG), session: token })).status).toBe(200);
    const before = JSON.stringify(o.store.get('state'));
    const narrower = interactionsGrantScopes(MCP_SERVER_ID, INTERACTIONS_APP_SCOPES).map((g) => ({ ...g, resources: g.resources.filter((r) => r !== 'vault:inbox.data') })).filter((g) => g.resources.length);
    const d = { ...olderGrant(), salt: 5n, caveats: [buildVaultRecordScopeCaveat(narrower), ...olderGrant().caveats.slice(1)] };
    expect((await o.post('grant', { delegation: await resign(d), session: token })).status).toBe(409);
    expect(JSON.stringify(o.store.get('state'))).toBe(before);
  });
  it('the real grant with DM bodies dropped below the canonical access (no read) is refused', async () => {
    const o = object(ORG);
    const withoutDmRead = interactionsGrantScopes(MCP_SERVER_ID, INTERACTIONS_APP_SCOPES).filter((g) => !g.resources.includes('vault:message.body:dm:*'));
    const d = { ...olderGrant(), salt: 6n, caveats: [buildVaultRecordScopeCaveat(withoutDmRead), ...olderGrant().caveats.slice(1)] };
    expect((await o.post('grant', { delegation: await resign(d), session: await session(PERSON) })).status).toBe(409);
  });
  it('the real grant naming another vault server is refused', async () => {
    const o = object(ORG);
    const d = { ...olderGrant(), salt: 7n, caveats: [buildVaultRecordScopeCaveat(interactionsGrantScopes('another-vault', INTERACTIONS_APP_SCOPES)), ...olderGrant().caveats.slice(1)] };
    expect((await o.post('grant', { delegation: await resign(d), session: await session(PERSON) })).status).toBe(409);
  });
  it('the real grant on a session that neither is, custodies nor stewards the organization is refused', async () => {
    const o = object(ORG);
    const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
    const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN_ID}:${PERSON}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: `0x${'99'.repeat(32)}`, assurance: 'onchain-confirmed', role: 'custody-grade' } };
    const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
    const tok = `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
    expect((await o.post('grant', { delegation: await real(ORG), session: tok })).status).toBe(403);
    expect(o.store.get('state')).toBeUndefined();
  });
  it('an expired real grant is refused', async () => {
    const o = object(ORG);
    const d = H.buildApprovedInteractionsDelegation(ORG, SVC, MCP_SERVER_ID, -60).delegation;
    expect((await o.post('grant', { delegation: await resign(d), session: await session(PERSON) })).status).toBe(409);
  });
});
