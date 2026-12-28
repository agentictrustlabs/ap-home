// Spec 448 §0 / §D — the Home's organization features reach the organization's vault THROUGH THE ORGANIZATION'S OWN AGENT
// (its InteractionsDO, under the grant it holds), after the object verifies who is asking. Each feature that ran on the
// bearer path (audit CR-3) is exercised here twice: a steward presenting the organization's oversight wire succeeds; a
// person who is not a steward — with no wire, or with another organization's wire — is refused and nothing is written.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { buildCaveat, buildVaultRecordScopeCaveat, encodeAllowedTargetsTerms, encodeTimestampTerms, encodeValueTerms, type Caveat } from '@agenticprimitives/delegation';
import { oversightContractsFromEnv, oversightMintTargets } from '@ap-home/shared';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { sqliteAvailable, sqliteVault, vaultTools } from '../../vault/test/support/sqlite-vault.js';
import { observedActReads, observedChecksFrom, observedWireChecksFrom } from './helpers/observed-chain.js';
import { withRealAudit } from './helpers/audit-store.js';

const ORG = '0x2222222222222222222222222222222222222222';
const OTHER_ORG = '0x7777777777777777777777777777777777777770';
const STEWARD = '0x3333333333333333333333333333333333333333';
const STRANGER = '0x6666666666666666666666666666666666666666';
const CHAIN = 84532;
const BROKER_ISS = 'https://home.example.test';
const AUD = 'demo-sso';
const KID = 'test-key-1';
const ENV = {
  CHAIN_ID: String(CHAIN),
  DELEGATION_MANAGER: '0x4444444444444444444444444444444444444444',
  TIMESTAMP_ENFORCER: '0xBb8fF9c82417189c6EfeBbB369e9dd9d651aa0f3',
  VALUE_ENFORCER: '0x3D2abD6c7C1319f2bbA96B3b76A7e0d92C620A39',
  ALLOWED_TARGETS_ENFORCER: '0xb06252FaD1D41B9943c73ec696Af70F268581625',
  ALLOWED_METHODS_ENFORCER: '0x5555555555555555555555555555555555555555',
  AGENT_RELATIONSHIP: '0x7777777777777777777777777777777777777777',
  AGENT_NAME_REGISTRY: '0x8888888888888888888888888888888888888888',
  PERMISSIONLESS_SUBREGISTRY: '0x9999999999999999999999999999999999999999',
};
type A = `0x${string}`;
const caip = (a: string) => `eip155:${CHAIN}:${a}`;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown;
async function session(sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const p = { iss: BROKER_ISS, aud: AUD, sub: caip(sub), iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: 'cred', assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
/** The organization's oversight wire to `person`, built the way the Home mints it (`siteCaveats`). */
const oversight = (org: string, person: string) => {
  const caveats: Caveat[] = [
    buildCaveat(ENV.TIMESTAMP_ENFORCER as A, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600)),
    buildCaveat(ENV.VALUE_ENFORCER as A, encodeValueTerms(0n)),
    buildCaveat(ENV.ALLOWED_TARGETS_ENFORCER as A, encodeAllowedTargetsTerms(oversightMintTargets(oversightContractsFromEnv(ENV)) as A[])),
  ];
  return { delegator: org, delegate: person, authority: `0x${'ff'.repeat(32)}`, salt: '1', signature: `0x${'ab'.repeat(65)}`, caveats };
};
const memberAccess = (org: string, person: string, resources: string[]) => {
  const c = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources, ops: ['read'] }]);
  return { delegator: org, delegate: person, authority: `0x${'ff'.repeat(32)}`, salt: '2', signature: `0x${'ab'.repeat(65)}`, caveats: [{ enforcer: c.enforcer, terms: c.terms, args: '0x' }] };
};
const scope = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] }] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
const grant = { delegator: ORG, delegate: '0x4444444444444444444444444444444444444441', authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }], salt: '0', signature: `0x${'ab'.repeat(65)}` };

let dobj: InteractionsDO; let restore: () => void;
let tools: ReturnType<typeof vaultTools>;
const entitlementCalls: Array<{ tool: string; args: unknown }> = [];
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] };
  signer = kp.privateKey;
});
beforeEach(() => {
  entitlementCalls.length = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => new Response(JSON.stringify(String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url).includes('jwks') ? jwks : { ok: true }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
  const { vault } = sqliteVault();
  tools = vaultTools(vault, ORG);
  const deps: InteractionsDeps = {
    async erc1271() { return true; },
    async isRevoked() { return false; },
    authorityReads: observedActReads({ isValidSig: () => true }),
    async vaultTool(_g, toolName, args) {
      if (toolName === 'list_vault_record') return Response.json({ ok: true, records: [
        { record_type: 'org.profile', updated_at: '2026-12-01' },
        { record_type: 'credential.received:organization:ap-account-v1:0x' + 'a'.repeat(64), updated_at: '2026-12-02' },
      ] });
      if (toolName.includes('entitle')) { entitlementCalls.push({ tool: toolName, args }); return new Response(JSON.stringify({ ok: true, id: 'urn:ap:entitlement:1', entitlements: [] }), { status: 200 }); }
      const r = await tools(toolName, args as Record<string, unknown>);
      return new Response(JSON.stringify(r.body), { status: r.status });
    },
  };
  const store = new Map<string, unknown>([['state', { grant }]]);
  dobj = new InteractionsDO(
    { id: { name: ORG }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    withRealAudit({ ...ENV, RPC_URL: 'https://rpc.example.test', MCP_URL: 'https://mcp.example.test', BROKER_ISS, BROKER_JWKS_URL: 'https://home.example.test/jwks', DEMO_SSO_AUD: AUD }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
    deps,
  );
});
afterEach(() => restore());

const call = async (op: string, sub: string, extra: Record<string, unknown> = {}) => {
  const r = await dobj.fetch(new Request(`https://do.test/interactions/${ORG}/${op}`, { method: 'POST', body: JSON.stringify({ session: await session(sub), ...extra }), headers: { 'Content-Type': 'application/json' } }));
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
};
const asSteward = { stewardship: oversight(ORG, STEWARD) };
/** The refusals every feature must meet: no wire, a wire this stranger forged in the steward's name, another org's wire. */
const strangerTries = () => [{}, { stewardship: oversight(ORG, STEWARD) }, { stewardship: oversight(OTHER_ORG, STRANGER) }];

describe.skipIf(!sqliteAvailable)('steward access through the organization\'s own agent (spec 448 §0 / §D)', () => {
  const FEATURES: Array<[string, string, unknown]> = [
    ['organization profile view/edit', 'org.profile', { v: 1, displayName: 'Hope Church' }],
    ['organization lifecycle', 'org.lifecycle', { v: 1, status: 'active' }],
    ['alliances (member list)', 'impact-alliance-members', { v: 1, members: [OTHER_ORG] }],
    ['household setup / workspace record', `workspace:${OTHER_ORG}`, { v: 1, label: 'Home' }],
    ['workspace governor', 'workspace.governor', { governedBy: OTHER_ORG }],
    ['mission registry', 'cardroom.mission.presence', { type: 'MissionPresenceV1' }],
    ['Card Studio', 'agent-cards:index', { cards: [] }],
  ];

  it.each(FEATURES)('%s — a steward writes and reads it back', async (_f, recordType, data) => {
    expect((await call('steward.record.put', STEWARD, { ...asSteward, recordType, data })).status).toBe(200);
    const r = await call('steward.record.get', STEWARD, { ...asSteward, recordType });
    expect(r.body).toMatchObject({ ok: true, data });
  });

  it.each(FEATURES)('%s — a non-steward is refused, and nothing is written', async (_f, recordType, data) => {
    for (const extra of strangerTries()) {
      expect((await call('steward.record.put', STRANGER, { ...extra, recordType, data })).status).toBe(403);
      expect((await call('steward.record.get', STRANGER, { ...extra, recordType })).status).toBe(403);
    }
    expect((await tools('get_vault_record', { recordType })).body.data ?? null).toBeNull();
  });

  it('organization lists and the held-agent Library — a steward lists and reads; a non-steward is refused', async () => {
    await call('steward.record.put', STEWARD, { ...asSteward, recordType: 'org.profile', data: { v: 1 } });
    await tools('set_vault_record', { recordType: 'content.artifact.a1', data: { id: 'a1', name: 'notes.md' } });
    const listing = await call('steward.record.list', STEWARD, asSteward);
    expect(listing.status).toBe(200);
    expect(listing.body.records).toEqual([{ record_type: 'org.profile', updated_at: '2026-12-01' }]);
    expect((await call('steward.record.get', STEWARD, { ...asSteward, recordType: 'content.artifact.a1' })).body).toMatchObject({ ok: true, data: { id: 'a1' } });
    expect((await call('steward.record.getMany', STEWARD, { ...asSteward, recordTypes: ['org.profile', 'content.artifact.a1'] })).body).toMatchObject({ ok: true });
    for (const extra of strangerTries()) {
      expect((await call('steward.record.list', STRANGER, extra)).status).toBe(403);
      expect((await call('steward.record.get', STRANGER, { ...extra, recordType: 'content.artifact.a1' })).status).toBe(403);
      expect((await call('steward.record.getMany', STRANGER, { ...extra, recordTypes: ['content.artifact.a1'] })).status).toBe(403);
    }
  });

  it.each(['issue', 'revoke', 'list', 'group', 'entitled'])('entitlements administration (%s) — a steward reaches the vault under the organization\'s grant; a non-steward does not', async (action) => {
    const args = { issue: { subject: STRANGER, recordType: 'org.profile' }, revoke: { id: 'urn:ap:entitlement:1' }, list: {}, group: { groupId: 'urn:alliance:x', members: [STRANGER], op: 'add' }, entitled: { owner: OTHER_ORG, recordType: 'impact-profile' } }[action];
    const op = action === 'entitled' ? 'steward.entitled.get' : `steward.entitlement.${action}`;
    expect((await call(op, STEWARD, { ...asSteward, args })).status).toBe(200);
    expect(entitlementCalls).toHaveLength(1);
    for (const extra of strangerTries()) expect((await call(op, STRANGER, { ...extra, args })).status).toBe(403);
    expect(entitlementCalls).toHaveLength(1);
  });

  it('a steward may not write the interaction plane\'s own records around the object', async () => {
    for (const recordType of ['inbox.data', 'directory.data', 'conversation.index', 'org.membership:member:0x1']) {
      expect((await call('steward.record.put', STEWARD, { ...asSteward, recordType, data: {} })).status).toBe(400);
    }
  });

  it('a member reads only the record its member-access wire names', async () => {
    await call('steward.record.put', STEWARD, { ...asSteward, recordType: 'org.profile', data: { v: 1, displayName: 'Hope' } });
    const scopedAccess = memberAccess(ORG, STRANGER, ['vault:org.profile']);
    expect((await call('steward.record.get', STRANGER, { scopedAccess, recordType: 'org.profile' })).body).toMatchObject({ ok: true, data: { displayName: 'Hope' } });
    expect((await call('steward.record.get', STRANGER, { scopedAccess, recordType: 'org.lifecycle' })).status).toBe(403);
    expect((await call('steward.record.put', STRANGER, { scopedAccess, recordType: 'org.profile', data: {} })).status).toBe(403);
  });

  it('the organization itself (its own session) needs no wire', async () => {
    expect((await call('steward.record.put', ORG, { recordType: 'org.profile', data: { v: 2 } })).status).toBe(200);
  });
});
