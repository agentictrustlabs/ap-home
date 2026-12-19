// Negative twins for audit 2026-12-02 P3-6: `grant` / `grant.delivery.put` replaced the principal's grant with ANY
// principal-signed wire to the service delegate, taking no session — a narrower read grant (every op then 409 stale: a
// denial of service), a revoked or expired one, or one this object had already replaced. Now: the principal's own session
// (or its custodian's or steward's), a live wire, not superseded, whose scope set is complete per server and per op, to a
// configured delegate.
import { fixturePasskey, installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat, buildCaveat, encodeTimestampTerms } from '@agenticprimitives/delegation';
import { withRealAudit, sqliteD1, type SqliteD1 } from './helpers/audit-store.js';

const ALICE = '0x2222222222222222222222222222222222222222';
const MALLORY = '0x6666666666666666666666666666666666666666';
const SVC = '0x4444444444444444444444444444444444444444';
const TS = '0x' + '5'.repeat(40);
const ISS = 'https://home.example.test'; const KID = 'k1'; const CHAIN = 84532;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  installPasskeyRpc(CHAIN, [ALICE, MALLORY]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());
async function session(sub: string) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: fixturePasskey(sub), assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}

type Group = { server?: string; resources: string[]; ops: string[] };
const wire = (groups: Group[], salt = '7', window?: [number, number]) => {
  const scope = buildVaultRecordScopeCaveat(groups.map((g) => ({ server: g.server ?? 'demo-mcp', resources: g.resources, ops: g.ops })) as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
  const caveats = [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }, ...(window ? [{ ...buildCaveat(TS as `0x${string}`, encodeTimestampTerms(window[0], window[1])), args: '0x' }] : [])];
  return { delegator: ALICE, delegate: SVC, authority: `0x${'0'.repeat(64)}`, caveats, salt, signature: `0x${'ab'.repeat(65)}` };
};
const full = (salt = '7', window?: [number, number]) => wire([{ resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] }], salt, window);
const delivery = (salt = '9') => wire([{ resources: ['vault:message.body:dm:*', 'vault:inbox.data'], ops: ['write'] }], salt);
const make = (revoked: boolean, over: Record<string, unknown> = {}, audit: SqliteD1 = sqliteD1()) => {
  const store = new Map<string, unknown>();
  const deps: InteractionsDeps = { async erc1271() { return true; }, async isRevoked() { return revoked; }, async isCustodian() { return false; } };
  const dobj = new InteractionsDO(
    { id: { name: ALICE }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: '0x' + '3'.repeat(40), INTERACTIONS_SERVICE_SA: SVC, TIMESTAMP_ENFORCER: TS, BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', ...over }, audit) as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
  );
  const put = async (op: string, w: unknown, who: string | null = ALICE) => dobj.fetch(new Request(`https://do.test/interactions/${ALICE}/${op}`, { method: 'POST', body: JSON.stringify({ delegation: w, ...(who ? { session: await session(who) } : {}) }), headers: { 'Content-Type': 'application/json' } }));
  return { store, put };
};

describe('the stored grant is replaced only by a live, complete wire (audit P3-6)', () => {
  it('a narrower wire to the same delegate (a read grant) is refused, and the stored grant stands', async () => {
    const { store, put } = make(false);
    expect((await put('grant', full())).status).toBe(200);
    const before = JSON.stringify(store.get('state'));
    expect((await put('grant', wire([{ resources: ['vault:inbox.data'], ops: ['read', 'write'] }], '8'))).status).toBe(409);
    expect(JSON.stringify(store.get('state'))).toBe(before);
  });
  it('a revoked grant or delivery grant is refused', async () => {
    const { store, put } = make(true);
    expect((await put('grant', full())).status).toBe(403);
    expect((await put('grant.delivery.put', delivery())).status).toBe(403);
    expect(store.get('state')).toBeUndefined();
  });
});

describe('who may store, and which wire (audit P3-6 review)', () => {
  it('no session, or a session that is neither the agent, its custodian nor its steward, stores nothing', async () => {
    const { store, put } = make(false);
    expect((await put('grant', full(), null)).status).toBe(401);
    expect((await put('grant', full(), MALLORY)).status).toBe(403);
    expect((await put('grant.delivery.put', delivery(), MALLORY)).status).toBe(403);
    expect(store.get('state')).toBeUndefined();
  });
  it('an expired wire, and a wire this object already replaced, are refused', async () => {
    const { put } = make(false);
    const now = Math.floor(Date.now() / 1000);
    expect((await put('grant', full('7', [0, now - 10]))).status).toBe(409);
    const first = full('1'); const second = full('2');
    expect((await put('grant', first)).status).toBe(200);
    expect((await put('grant', second)).status).toBe(200);
    expect((await put('grant', first)).status).toBe(409); // rollback to the superseded wire
  });
  it('the scope set is judged per server and per op: a read-only group, or another server\'s, does not complete it', async () => {
    const { put } = make(false);
    const half = [...REQUIRED_SCOPES].slice(0, 5);
    const rest = [...REQUIRED_SCOPES].slice(5);
    expect((await put('grant', wire([{ resources: half, ops: ['read', 'write'] }, { resources: rest, ops: ['read'] }], '3'))).status).toBe(409);
    expect((await put('grant', wire([{ resources: half, ops: ['read', 'write'] }, { server: 'another-vault', resources: rest, ops: ['read', 'write'] }], '4'))).status).toBe(409);
  });
  it('a delivery wire without the delivery scope set is refused; with no delegate configured nothing is stored', async () => {
    const { put } = make(false);
    expect((await put('grant.delivery.put', wire([{ resources: ['vault:org.invite:*'], ops: ['read', 'write'] }], '5'))).status).toBe(409);
    const bare = make(false, { INTERACTIONS_SERVICE_SA: undefined });
    expect((await bare.put('grant', full())).status).toBe(503);
    expect((await bare.put('grant.delivery.put', delivery())).status).toBe(503);
  });
});

describe('B6 / spec 450 M14 — storing the grant is an authority op: recorded before it runs', () => {
  it('stored: interactions.op.begin + done in the chained store, with the body by digest only', async () => {
    const d = sqliteD1();
    const { store, put } = make(false, {}, d);
    expect((await put('grant', full())).status).toBe(200);
    expect(store.get('state')).toBeDefined();
    const rows = d.sqlite.prepare('SELECT action, context_json FROM audit_events ORDER BY chain_seq').all() as Array<{ action: string; context_json: string }>;
    expect(rows.map((r) => r.action)).toEqual(['interactions.op.begin', 'interactions.op.done']);
    const ctx = JSON.stringify(rows);
    expect(ctx).toContain('requestDigest');
    expect(ctx).not.toContain('ab'.repeat(65));   // the wire's signature never enters the store
  });
  it('NEGATIVE TWIN — store down: 503 in words, and the grant is NOT stored', async () => {
    const d = sqliteD1(); d.down = true;
    const { store, put } = make(false, {}, d);
    const r = await put('grant', full());
    expect(r.status).toBe(503);
    expect(((await r.json()) as { code?: string }).code).toBe('audit-unrecorded');
    expect(store.get('state')).toBeUndefined();
  });
  it('a read op answers with the store down (reads never wait on it)', async () => {
    const d = sqliteD1(); d.down = true;
    const { put } = make(false, {}, d);
    expect((await put('status', null)).status).not.toBe(503);
  });
});

// Found live 2026-12-15: a person's delivery grant named a delivery agent the estate had retired. `status` said
// `deliveryGranted: true` (presence), so the Home never re-issued it, and the vault refused every inbound write under
// it ("the leaf was issued for other delegates") — mail sent to them never arrived.
describe('status reports a delivery grant only while it can admit mail', () => {
  const RETIRED = '0x7777777777777777777777777777777777777777';
  const status = async (put: ReturnType<typeof make>['put']) => (await (await put('status', null)).json()) as { deliveryGranted?: boolean; deliveryStale?: string };

  it('a grant to the configured delivery agent is granted', async () => {
    const { put } = make(false);
    expect((await put('grant.delivery.put', delivery())).status).toBe(200);
    expect(await status(put)).toMatchObject({ deliveryGranted: true });
    expect((await status(put)).deliveryStale).toBeUndefined();
  });
  it('a stored grant naming a retired delivery agent is not granted, and says why', async () => {
    const { store, put } = make(false);
    store.set('state', { deliveryGrant: { ...delivery(), delegate: RETIRED } });
    expect(await status(put)).toMatchObject({ deliveryGranted: false, deliveryStale: 'delivery-agent-changed' });
  });
  it('a stored grant whose window has closed is not granted', async () => {
    const { store, put } = make(false);
    const past = Math.floor(Date.now() / 1000) - 60;
    store.set('state', { deliveryGrant: wire([{ resources: ['vault:message.body:dm:*', 'vault:inbox.data'], ops: ['write'] }], '9', [0, past]) });
    expect(await status(put)).toMatchObject({ deliveryGranted: false, deliveryStale: 'expired' });
  });
  it('no delivery grant is absent, not stale', async () => {
    const { put } = make(false);
    const s = await status(put);
    expect(s.deliveryGranted).toBe(false);
    expect(s.deliveryStale).toBeUndefined();
  });
});
