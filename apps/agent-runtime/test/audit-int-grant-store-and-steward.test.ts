// HOME-integration review, blocking items 1 and 2 (audit 2026-12-02 P3-6, spec 448 §0): WHO MAY STORE an agent's grant,
// and who reaches an organization's records through its own agent, is ONE predicate (`mayActFor`, stands-for.ts):
// the agent itself, a session whose credential custodies it on chain, or a verified steward of it — whether the
// stewardship wire is presented or held on the person's own record. These exercise the session kinds the Home issues
// (passkey, key service, wallet) and the runtime's own team / organization genesis (`provisionPlanes`), which stores the
// new agent's planes in-Worker for the run's verified asker and was refused 401 by the store gate.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { buildCaveat, buildVaultRecordScopeCaveat, encodeAllowedTargetsTerms, encodeTimestampTerms, encodeValueTerms, type Caveat } from '@agenticprimitives/delegation';
import { oversightContractsFromEnv, oversightMintTargets } from '@ap-home/shared';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { observedActReads, observedChecksFrom, observedWireChecksFrom, observedFromReadContract } from './helpers/observed-chain.js';
import { withRealAudit } from './helpers/audit-store.js';

const ORG = '0x2222222222222222222222222222222222222222';
const PERSON = '0x3333333333333333333333333333333333333333';
const STRANGER = '0x6666666666666666666666666666666666666666';
const SVC = '0x4444444444444444444444444444444444444441';
const PASSKEY = '0x' + 'a1'.repeat(32);
const CSUB = '0x' + 'c5'.repeat(20);
const MARKER = 'in-worker-marker';
const CHAIN = 84532; const ISS = 'https://home.example.test'; const KID = 'k1';
const ENV = {
  CHAIN_ID: String(CHAIN), RPC_URL: 'https://rpc.example.test', DELEGATION_MANAGER: '0x4444444444444444444444444444444444444444',
  TIMESTAMP_ENFORCER: '0xBb8fF9c82417189c6EfeBbB369e9dd9d651aa0f3', VALUE_ENFORCER: '0x3D2abD6c7C1319f2bbA96B3b76A7e0d92C620A39',
  ALLOWED_TARGETS_ENFORCER: '0xb06252FaD1D41B9943c73ec696Af70F268581625', AGENT_RELATIONSHIP: '0x7777777777777777777777777777777777777777',
  AGENT_NAME_REGISTRY: '0x8888888888888888888888888888888888888888', PERMISSIONLESS_SUBREGISTRY: '0x9999999999999999999999999999999999999999',
  INTERACTIONS_SERVICE_SA: SVC, BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', A2A_INTERNAL_MARKER: MARKER,
};
type A = `0x${string}`;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());
async function session(sub: string, principal: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { assurance: 'onchain-confirmed', role: 'custody-grade', ...principal } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const passkeySession = (sub = PERSON) => session(sub, { kind: 'passkey', id: PASSKEY });
const kmsSession = (sub = PERSON) => session(sub, { kind: 'oidc', id: 'https://accounts.google.com#42' });

const scope = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] }] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
const planeWindow = buildCaveat(ENV.TIMESTAMP_ENFORCER as A, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600));
const grantWire = (salt = '7') => ({ delegator: ORG, delegate: SVC, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }, planeWindow], salt, signature: '0x03' });
const delivery = (() => { const c = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:message.body:dm:*', 'vault:inbox.data'], ops: ['write'] }] as never); return { delegator: ORG, delegate: SVC, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: c.enforcer, terms: c.terms, args: '0x' }, planeWindow], salt: '9', signature: '0x03' }; })();
/** The organization's oversight wire to `person`, the way the Home mints it. */
const oversight = (org: string, person: string) => {
  const caveats: Caveat[] = [
    buildCaveat(ENV.TIMESTAMP_ENFORCER as A, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600)),
    buildCaveat(ENV.VALUE_ENFORCER as A, encodeValueTerms(0n)),
    buildCaveat(ENV.ALLOWED_TARGETS_ENFORCER as A, encodeAllowedTargetsTerms(oversightMintTargets(oversightContractsFromEnv(ENV)) as A[])),
  ];
  return { delegator: org, delegate: person, authority: `0x${'ff'.repeat(32)}`, salt: '1', signature: `0x${'ab'.repeat(65)}`, caveats };
};

function make(o: { custodies?: Array<[string, string]>; links?: Record<string, unknown>; withGrant?: boolean } = {}) {
  const held = new Set((o.custodies ?? []).map(([a, c]) => `${a.toLowerCase()}:${c.toLowerCase()}`));
  const store = new Map<string, unknown>(o.withGrant ? [['state', { grant: grantWire('1') }]] : []);
  const vaultCalls: string[] = [];
  const deps: InteractionsDeps = {
    async erc1271() { return true; }, async isRevoked() { return false; },
    authorityReads: observedActReads({ isValidSig: () => true }),
    async isCustodian(a, c) { return held.has(`${a.toLowerCase()}:${c.toLowerCase()}`); },
    async hasPasskey(a, d) { return held.has(`${a.toLowerCase()}:${d.toLowerCase()}`); },
    async keyServiceCustodian() { return CSUB as A; },
    async readLinks(p) { return o.links?.[p.toLowerCase()] ?? null; },
    async vaultTool(_g, toolName) { vaultCalls.push(toolName); return new Response(JSON.stringify({ ok: true, record: { data: { v: 1 } } }), { status: 200 }); },
  };
  const dobj = new InteractionsDO(
    { id: { name: ORG }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    withRealAudit(ENV) as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
  );
  const call = (op: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => dobj.fetch(new Request(`https://do.test/interactions/${ORG}/${op}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }));
  return { store, call, vaultCalls };
}

describe('a person creating an organization stores its grants by the custody of her credential (HOME-integration item 1)', () => {
  it('passkey: the organization her passkey custodies takes her interactions and delivery grants', async () => {
    const { call, store } = make({ custodies: [[ORG, PASSKEY]] });
    expect((await call('grant', { delegation: grantWire(), session: await passkeySession() })).status).toBe(200);
    expect((await call('grant.delivery.put', { delegation: delivery, session: await passkeySession() })).status).toBe(200);
    expect((store.get('state') as { grant?: unknown }).grant).toBeTruthy();
  });
  it('key service: the organization her C_sub custodies takes her grants', async () => {
    const { call } = make({ custodies: [[ORG, CSUB]] });
    expect((await call('grant', { delegation: grantWire(), session: await kmsSession() })).status).toBe(200);
  });
  it('a passkey or key-service person whose credential does NOT custody it, and who is no steward, stores nothing', async () => {
    const { call, store } = make({ custodies: [[STRANGER, PASSKEY]] });
    expect((await call('grant', { delegation: grantWire(), session: await passkeySession() })).status).toBe(403);
    expect((await call('grant', { delegation: grantWire(), session: await kmsSession() })).status).toBe(403);
    expect(store.get('state')).toBeUndefined();
  });
});

describe('the runtime\'s own genesis stores the new agent\'s planes for the run\'s verified asker (HOME-integration item 2)', () => {
  const asker = { person: PERSON, credential: { kind: 'passkey', credentialIdDigest: PASSKEY } };
  it('in-Worker, with the asker whose credential custodies the new agent: stored', async () => {
    const { call } = make({ custodies: [[ORG, PASSKEY]] });
    expect((await call('grant', { delegation: grantWire(), asker }, { 'x-ap-internal': MARKER })).status).toBe(200);
    expect((await call('grant.delivery.put', { delegation: delivery, asker }, { 'x-ap-internal': MARKER })).status).toBe(200);
  });
  it('without the in-Worker marker the asker is not believed; with an asker whose credential does not custody it, refused', async () => {
    const { call, store } = make({ custodies: [[ORG, PASSKEY]] });
    expect((await call('grant', { delegation: grantWire(), asker })).status).toBe(401);
    expect((await call('grant', { delegation: grantWire(), asker }, { 'x-ap-internal': 'guess' })).status).toBe(401);
    expect((await call('grant', { delegation: grantWire(), asker: { person: PERSON, credential: { kind: 'eoa', address: STRANGER } } }, { 'x-ap-internal': MARKER })).status).toBe(403);
    expect((await call('grant', { delegation: grantWire(), asker: { person: 'nobody' } }, { 'x-ap-internal': MARKER })).status).toBe(400);
    expect(store.get('state')).toBeUndefined();
  });
});

describe('stewardship has one meaning wherever its wire comes from (HOME-integration item 1)', () => {
  it('a steward whose wire is HELD on her own record (none presented) stores the organization\'s grant, as one presenting it does', async () => {
    const held = make({ links: { [PERSON]: { orgs: { [ORG]: { relationship: 'steward', stewardshipDelegation: oversight(ORG, PERSON) } } } } });
    expect((await held.call('grant', { delegation: grantWire(), session: await session(PERSON, { kind: 'siwe-eoa', id: STRANGER }) })).status).toBe(200);
    const presented = make();
    expect((await presented.call('grant', { delegation: grantWire(), session: await session(PERSON, { kind: 'siwe-eoa', id: STRANGER }), stewardship: oversight(ORG, PERSON) })).status).toBe(200);
  });
  it('a row that SAYS steward with no wire, or another organization\'s wire, is not stewardship', async () => {
    const noWire = make({ links: { [PERSON]: { orgs: { [ORG]: { relationship: 'steward' } } } } });
    expect((await noWire.call('grant', { delegation: grantWire(), session: await passkeySession() })).status).toBe(403);
    const other = make({ links: { [PERSON]: { orgs: { [ORG]: { relationship: 'steward', stewardshipDelegation: oversight(STRANGER, PERSON) } } } } });
    expect((await other.call('grant', { delegation: grantWire(), session: await passkeySession() })).status).toBe(403);
  });
  it('steward access to the organization\'s records: the passkey person who custodies it reads, with no wire; a stranger does not', async () => {
    const mine = make({ custodies: [[ORG, PASSKEY]], withGrant: true });
    expect((await mine.call('steward.record.get', { recordType: 'org.profile', session: await passkeySession() })).status).toBe(200);
    const theirs = make({ withGrant: true });
    expect((await theirs.call('steward.record.get', { recordType: 'org.profile', session: await passkeySession() })).status).toBe(403);
    expect(theirs.vaultCalls).toEqual([]);
  });
});

describe('the runtime\'s genesis posts its planes in-Worker, naming the verified asker (HOME-integration item 2)', () => {
  it('provisionPlanes carries the internal marker and the asker, never a session', async () => {
    const { teamGenesisDeps } = await import('../src/index.js');
    const seen: Array<{ op: string; internal: string | null; body: Record<string, unknown> }> = [];
    const INTERACTIONS = { idFromName: (n: string) => n, get: () => ({ fetch: async (req: Request) => { seen.push({ op: new URL(req.url).pathname.split('/').pop()!, internal: req.headers.get('x-ap-internal'), body: await req.json() as Record<string, unknown> }); return new Response(JSON.stringify({ ok: true })); } }) };
    const g = teamGenesisDeps({ ...ENV, INTERACTIONS } as never, { write: async () => {} } as never);
    const w = { wire: { delegator: ORG, delegate: SVC, authority: '0x', caveats: [], salt: 1n, signature: '0x03' } };
    const out = await g.provisionPlanes!(ORG as A, { interactions: w, sessionLeaf: w, delivery: w }, { person: PERSON as A, credential: { kind: 'passkey', credentialIdDigest: PASSKEY as A, pubKeyX: '1', pubKeyY: '2', rpIdHash: PASSKEY as A } });
    expect(out.ok).toBe(true);
    expect(seen.map((s) => s.op)).toEqual(['grant', 'grant.delivery.put']);
    for (const s of seen) {
      expect(s.internal).toBe(MARKER);
      expect(s.body.session).toBeUndefined();
      expect(s.body.asker).toEqual({ person: PERSON, credential: { kind: 'passkey', credentialIdDigest: PASSKEY } });
    }
  });
});
