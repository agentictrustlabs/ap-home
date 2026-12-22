// STEWARD ACCESS AND `mayActFor`'S STEWARD CLAUSE AGAINST THE WIRES THE HOME ACTUALLY MINTS (spec 448 §0 / §D; the sweep
// after the 2026-12-02 rollout defect). The steward tests beside this one build the oversight wire from the package encoders
// against an env they invent; a Home whose chain table named different governance contracts than the runtime's env would
// pass them and refuse every real steward. Here:
//   · the runtime's env is faithnet's DEPLOYED vars (`[env.faithnet.vars]` in wrangler.toml);
//   · the oversight wire is the Home's `buildApprovedSiteDelegation` (its `siteCaveats`, from the Home's faithchain table);
//   · the organization's interactions grant is the Home's `issueInteractionsDelegation`, stored through the real `grant` op;
//   · the vault applies the package's own record-scope matcher (`vaultRecordScopeAllows`) to the grant the object holds.
// Faked: only the chain (ERC-1271 accepts the digests the organization approved; nothing is revoked) and the vault's storage.
import { fixturePasskey, installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Address, Hex } from 'viem';
import { decodeVaultRecordScopeTerms, vaultRecordScopeAllows, VAULT_RECORD_SCOPE_ENFORCER, buildCaveat, encodeAllowedTargetsTerms } from '@agenticprimitives/delegation';
import { InteractionsDO, type InteractionsDeps } from '../src/interactions-do.js';
import { wranglerVars } from '../../../scripts/estate-shape.mts';
import { observedActReads } from './helpers/observed-chain.js';
import { withRealAudit } from './helpers/audit-store.js';

const H = await import('../../home/src/lib/delegation');
const { CHAIN_ID, CONTRACTS } = await import('../../home/src/lib/chain');
const { MCP_SERVER_ID } = await import('../../home/src/lib/inbox-delivery');

const FAITHNET = wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'faithnet');
const ORG = '0x2222222222222222222222222222222222222222' as Address;
const STEWARD = '0x3333333333333333333333333333333333333333' as Address;
const STRANGER = '0x6666666666666666666666666666666666666666' as Address;
const SVC = FAITHNET.INTERACTIONS_SERVICE_SA as Address;
const ISS = 'https://home.example.test'; const KID = 'k1';

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  installPasskeyRpc(CHAIN_ID, [STEWARD, STRANGER]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());
/** A custody-grade Home session of `sub` whose passkey custodies nothing here — a steward only by the wire it presents. */
async function session(sub: string) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN_ID}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: fixturePasskey(sub), assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}

function organization() {
  const approved = new Set<string>();
  const records = new Map<string, unknown>();
  const store = new Map<string, unknown>();
  const deps: InteractionsDeps = {
    async erc1271(account, digest, signature) { return account.toLowerCase() === ORG.toLowerCase() && signature === '0x03' && approved.has(digest.toLowerCase()); },
    async isRevoked() { return false; },
    // aims-w2 H2 — verifyWire's reads: the real observation cache over a chain where the org's account approved these digests.
    authorityReads: observedActReads({ isValidSig: (account, digest, signature) => account.toLowerCase() === ORG.toLowerCase() && signature === '0x03' && approved.has(digest.toLowerCase()) }),
    async isCustodian() { return false; },
    async hasPasskey() { return false; },
    // The vault: the package's record-scope matcher over the grant the object presents.
    async vaultTool(grant, toolName, args) {
      const cav = grant.caveats.find((c) => (c.enforcer ?? '').toLowerCase() === VAULT_RECORD_SCOPE_ENFORCER.toLowerCase());
      const scopes = cav?.terms ? decodeVaultRecordScopeTerms(cav.terms as Hex) : [];
      const recordType = String((args as { recordType?: string }).recordType ?? '');
      const op = toolName.startsWith('set') ? 'write' : 'read';
      if (!vaultRecordScopeAllows(scopes, { server: MCP_SERVER_ID, resource: `vault:${recordType}`, op })) return new Response(JSON.stringify({ ok: false, error: 'record_scope_denied' }), { status: 403 });
      if (op === 'write') { records.set(recordType, (args as { data?: unknown }).data); return new Response(JSON.stringify({ ok: true })); }
      return new Response(JSON.stringify({ ok: true, data: records.get(recordType) ?? null }));
    },
  };
  const dobj = new InteractionsDO(
    { id: { name: ORG }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    withRealAudit({ ...FAITHNET, RPC_URL: 'https://rpc.example.test', BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso' }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
    deps,
  );
  const call = async (op: string, sub: string, extra: Record<string, unknown>) => {
    const r = await dobj.fetch(new Request(`https://do.test/interactions/${ORG.toLowerCase()}/${op}`, { method: 'POST', body: JSON.stringify({ session: await session(sub), ...extra }), headers: { 'Content-Type': 'application/json' } }));
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  };
  /** The Home's oversight wire, org → person, pre-approved by the organization (spec 253 batching). */
  const oversightTo = (person: Address) => { const o = H.buildApprovedSiteDelegation(ORG, person); approved.add(o.digest.toLowerCase()); return H.toWire(o.delegation); };
  /** The Home's interactions grant for the organization, pre-approved the same way. */
  const realGrant = () => { const g = H.buildApprovedInteractionsDelegation(ORG, SVC, MCP_SERVER_ID); approved.add(g.digest.toLowerCase()); return H.toWire(g.delegation); };
  return { call, oversightTo, realGrant, approved, records, store };
}

describe("the Home's chain table and faithnet's runtime env name the same delegation domain", () => {
  it('chain id, delegation manager and the enforcers the oversight wire carries', () => {
    expect(String(CHAIN_ID)).toBe(FAITHNET.CHAIN_ID);
    expect(CONTRACTS.delegationManager.toLowerCase()).toBe(FAITHNET.DELEGATION_MANAGER!.toLowerCase());
    expect(CONTRACTS.timestampEnforcer.toLowerCase()).toBe(FAITHNET.TIMESTAMP_ENFORCER!.toLowerCase());
    expect(CONTRACTS.valueEnforcer.toLowerCase()).toBe(FAITHNET.VALUE_ENFORCER!.toLowerCase());
    expect(CONTRACTS.allowedTargetsEnforcer.toLowerCase()).toBe(FAITHNET.ALLOWED_TARGETS_ENFORCER!.toLowerCase());
  });
});

describe("a steward by the Home's own oversight wire (spec 448 §0; mayActFor's steward clause, real builders)", () => {
  it("stores the organization's real interactions grant — a steward who custodies nothing, presenting the wire", async () => {
    const o = organization();
    const r = await o.call('grant', STEWARD, { delegation: o.realGrant(), stewardship: o.oversightTo(STEWARD) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
  it('writes and reads org.profile through the organization\'s agent, judged by the vault against the real grant', async () => {
    const o = organization();
    expect((await o.call('grant', STEWARD, { delegation: o.realGrant(), stewardship: o.oversightTo(STEWARD) })).status).toBe(200);
    const wire = o.oversightTo(STEWARD);
    const put = await o.call('steward.record.put', STEWARD, { stewardship: wire, recordType: 'org.profile', data: { v: 1, displayName: 'Hope' } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const get = await o.call('steward.record.get', STEWARD, { stewardship: wire, recordType: 'org.profile' });
    expect(get.body).toMatchObject({ ok: true, data: { v: 1, displayName: 'Hope' } });
  });
  it('refuses: the wire presented by someone it does not name; no wire; a wire whose targets omit a governance contract; nothing is written', async () => {
    const o = organization();
    expect((await o.call('grant', STEWARD, { delegation: o.realGrant(), stewardship: o.oversightTo(STEWARD) })).status).toBe(200);
    const wire = o.oversightTo(STEWARD);
    expect((await o.call('steward.record.put', STRANGER, { stewardship: wire, recordType: 'org.profile', data: { v: 9 } })).status).toBe(403);
    expect((await o.call('steward.record.put', STEWARD, { recordType: 'org.profile', data: { v: 9 } })).status).toBe(403);
    // The Home's builder with the targets cut to one contract: not an oversight wire, however it is signed.
    const narrow = H.buildApprovedSiteDelegation(ORG, STEWARD);
    narrow.delegation.caveats = narrow.delegation.caveats.map((c) => c.enforcer.toLowerCase() === CONTRACTS.allowedTargetsEnforcer.toLowerCase() ? buildCaveat(CONTRACTS.allowedTargetsEnforcer, encodeAllowedTargetsTerms([CONTRACTS.agentNameRegistry])) : c);
    const { hashDelegation } = await import('@agenticprimitives/delegation');
    o.approved.add(hashDelegation(narrow.delegation, CHAIN_ID, CONTRACTS.delegationManager).toLowerCase());
    expect((await o.call('steward.record.put', STEWARD, { stewardship: H.toWire(narrow.delegation), recordType: 'org.profile', data: { v: 9 } })).status).toBe(403);
    expect(o.records.has('org.profile')).toBe(false);
    // and a stranger presenting the steward's wire stores no grant
    expect((await o.call('grant', STRANGER, { delegation: o.realGrant(), stewardship: wire })).status).toBe(403);
  });
});
