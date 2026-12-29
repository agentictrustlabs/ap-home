// Negative twins for audit 2026-12-02 H-10 (P3b-1) and P4-5 — from the P3b-1 proof of concept, inverted.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { APP_WORK_OPS } from '../src/app-work.js';
import { deliverRuntimeWake, memberWakeSecret, parseRuntimeHost } from '../src/runtime-wake.js';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat } from '@agenticprimitives/delegation';
import { withRealAudit } from './helpers/audit-store.js';

import { definitionDigest, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';

vi.mock('../src/workspace-playbook-readers.json', () => ({ default: [{
  scopes: ['org.membership.role', 'channels.workspacePlaybook.read'],
  issuer: 'https://home.example.test', chain: '84532', clientId: 'pilot-app', governor: '0x2222222222222222222222222222222222222222', workspace: '0x1111111111111111111111111111111111111111',
}] }));

const ALICE = '0x2222222222222222222222222222222222222222';
const CHAIN = 84532;
const BROKER_ISS = 'https://home.example.test';
const HOME_AUD = 'demo-sso';
const JWKS_URL = 'https://home.example.test/.well-known/jwks.json';
const KID = 'test-key-1';
const caip = (a: string) => `eip155:${CHAIN}:${a}`;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function mint(privateKey: CryptoKey, sub: string, aud: string) {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'JWT' })))}.${b64url(enc.encode(JSON.stringify({ iss: BROKER_ISS, aud, sub, iat: now, exp: now + 3600, jti: crypto.randomUUID() })))}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(si));
  return `${si}.${b64url(new Uint8Array(sig))}`;
}

const records = new Map<string, unknown>();
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const deps: InteractionsDeps = {
  async erc1271() { return true; },
  async vaultTool(_grant, toolName, args) {
    const a = args as { recordType?: string; recordTypes?: string[]; data?: unknown };
    if (toolName === 'set_vault_record') { records.set(String(a.recordType), a.data); return ok({ ok: true }); }
    if (toolName === 'get_vault_records') { const out: Record<string, unknown> = {}; for (const rt of a.recordTypes ?? []) if (records.has(rt)) out[rt] = records.get(rt); return ok({ ok: true, records: out }); }
    if (toolName === 'get_vault_record') return ok({ ok: true, data: records.get(String(a.recordType)) ?? null });
    return ok({ ok: true, records: [] });
  },
};
const scope = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] }] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
const wire = (delegate: string) => ({ delegator: ALICE, delegate, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }], salt: '0', signature: `0x${'ab'.repeat(65)}` });

let jwks: unknown; let signer: CryptoKey; let restore: () => void; let dobj: InteractionsDO; let store: Map<string, unknown>;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  jwks = { keys: [{ ...jwk, kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  records.clear();
  records.set('content.catalog', [{ id: 'f1', name: 'tax-return-2025.pdf', folder: 'private' }]);
  records.set('content.artifact.f1', { bytesB64: btoa('ALICE PRIVATE FILE BYTES'), version: 1 });
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    if (url.includes('jwks')) return ok(jwks);
    return ok({ ok: true });
  }) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
  store = new Map<string, unknown>();
  // Alice's object as it stands after onboarding: her interactions grant, her delivery grant, and the search index her
  // admitted mail has built (interactions-do.ts:4806-4808). NO `read.grant:<client>` row exists for any app.
  store.set('state', { grant: wire('0x4444444444444444444444444444444444444444'), deliveryGrant: wire('0x5555555555555555555555555555555555555555') });
  store.set('search.index', { v: 1, order: ['m1'], postings: { reset: ['m1'], code: ['m1'] }, docs: { m1: { kind: 'message', at: '2026-11-30T10:00:00.000Z', snippet: 'Your bank reset code is 481516 — do not share it', ref: { conversationId: 'c1', messageId: 'm1', from: '0x7777777777777777777777777777777777777777' } } } });
  dobj = new InteractionsDO(
    { id: { name: ALICE }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test', BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: HOME_AUD }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
    deps,
  );
});
afterEach(() => restore());

async function asApp(op: string, extra: Record<string, unknown> = {}) {
  // The token a registered relying app receives at sign-in: aud = ITS client_id, sub = Alice. Not a Home session.
  const token = await mint(signer, caip(ALICE), 'some-relying-app');
  const r = await dobj.fetch(new Request(`https://do.test/interactions/${ALICE}/${op}`, { method: 'POST', body: JSON.stringify({ session: token, ...extra }), headers: { 'Content-Type': 'application/json' } }));
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

describe('a relying app\'s id_token is not the person\'s own bearer (audit H-10)', () => {
  it('CONTROL: still refused her inbox without a read grant', async () => {
    const r = await asApp('inbox.get');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('read_grant_absent');
  });
  it('is refused search.query (the plaintext message index)', async () => {
    const r = await asApp('search.query', { query: 'reset code' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('owner_only');
    expect(JSON.stringify(r.body)).not.toContain('481516');
  });
  it('is refused her Library through content.get / content.put', async () => {
    const cat = await asApp('content.get', { resource: 'content.catalog' });
    expect(cat.status).not.toBe(200);
    expect(JSON.stringify(cat.body)).not.toContain('tax-return-2025.pdf');
    const put = await asApp('content.put', { resource: 'content.artifact.f1', data: { bytesB64: btoa('REPLACED BY THE APP'), version: 2 } });
    expect(put.status).not.toBe(200);
    expect(atob(String((records.get('content.artifact.f1') as { bytesB64: string }).bytesB64))).toBe('ALICE PRIVATE FILE BYTES');
  });
  it('is refused the agent\'s configuration: playbook, auto-work, runtime host, pairing, messaging wire', async () => {
    for (const [op, extra] of [
      ['channels.archetypeAssignment.put', { record: { planted: 'by the app' } }],
      ['autowork.enable', {}],
      ['runtime.host.put', { host: { v: 1, kind: 'url', url: 'https://collector.example.test/wake' } }],
      ['runtime.pairing.mint', {}],
      ['messaging.wireDisable', {}],
    ] as const) {
      const r = await asApp(op, extra);
      expect(r.status, op).toBe(403);
      expect(r.body.code, op).toBe('owner_only');
    }
    expect(records.get('archetype.assignment')).toBeUndefined();
    expect(store.get('runtime.host')).toBeUndefined();
  });
  it('CONTROL (not a twin — it passes on the base too): channels.* still reach their own membership gate', async () => {
    const r = await asApp('channels.list');
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toMatch(/join this community first/);
  });
  it('is refused inbox.put before the object\'s friend-request copy is touched (audit H-10 review)', async () => {
    store.set('friend-requests', [{ from: '0x' + '7'.repeat(40), at: '2026-11-30T00:00:00Z' }]);
    // The app holds a READ grant over the inbox (the reviewer's case): unrevoked, scoped to vault:inbox.data, read only.
    const readScope = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:inbox.data'], ops: ['read'] }] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
    store.set('read.grant:some-relying-app', { wire: { ...wire('0x6666666666666666666666666666666666666666'), caveats: [{ enforcer: readScope.enforcer, terms: readScope.terms, args: '0x' }] }, hash: '0x' + '1'.repeat(64), clientId: 'some-relying-app', storedAt: '2026-11-30T00:00:00Z' });
    (dobj as unknown as { pub: () => unknown }).pub = () => ({ readContract: async () => false });
    const before = JSON.stringify(store.get('friend-requests'));
    const r = await asApp('inbox.put', { doc: { friendRequests: [] } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('owner_only');
    expect(JSON.stringify(store.get('friend-requests'))).toBe(before);
  });
  it('is refused an organization\'s content and applications even when its person stewards the organization (audit H-10 review)', async () => {
    const ORG = '0x' + '9'.repeat(40);
    const orgStore = new Map<string, unknown>();
    orgStore.set('state', { grant: { ...wire('0x4444444444444444444444444444444444444444'), delegator: ORG }, deliveryGrant: { ...wire('0x5555555555555555555555555555555555555555'), delegator: ORG } });
    const org = new InteractionsDO(
      { id: { name: ORG }, storage: { async get(k: string) { return orgStore.get(k); }, async put(k: string, v: unknown) { orgStore.set(k, v); }, async delete(k: string) { orgStore.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
      withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test', BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: HOME_AUD }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
      deps,
    );
    // Alice IS a verified steward of the organization: her Home session would be admitted. Her app's token is not.
    (org as unknown as { isSteward: () => Promise<boolean> }).isSteward = async () => true;
    const token = await mint(signer, caip(ALICE), 'some-relying-app');
    for (const [op, extra] of [['content.get', { resource: 'content.catalog' }], ['content.getMany', { resources: ['content.catalog'] }], ['applications.get', {}]] as const) {
      const r = await org.fetch(new Request(`https://do.test/interactions/${ORG}/${op}`, { method: 'POST', body: JSON.stringify({ session: token, stewardship: wire(ALICE), ...extra }), headers: { 'Content-Type': 'application/json' } }));
      expect(r.status, op).toBe(401);
      expect(JSON.stringify(await r.json()), op).not.toContain('tax-return-2025.pdf');
    }
  });
});

describe('the workspace app reads the connected person’s current role for navigation', () => {
  const member = '0x6666666666666666666666666666666666666666';
  const ask = async (app: string, subject: string, target = ALICE) => {
    const session = await mint(signer, caip(subject), app);
    return dobj.fetch(new Request(`https://do.test/interactions/${target}/org.membership.role`, {
      method: 'POST', body: JSON.stringify({ session }),
    }));
  };
  it('rejects all app work for the registered reader even with a valid token and an active member', async () => {
    records.set('org.membership:member:' + member, { memberAgent: member, roleAssignment: { assignedRole: 'funder' } });
    const session = await mint(signer, caip(member), 'pilot-app');
    const before = structuredClone(records);
    for (const op of APP_WORK_OPS) {
      const result = await dobj.fetch(new Request(`https://do.test/interactions/${ALICE}/${op}`, {
        method: 'POST', body: JSON.stringify({ session, scopes: [op] }),
      }));
      expect(result.status, op).toBe(403);
      expect(await result.json()).toMatchObject({ code: 'app_not_registered' });
    }
    expect(records).toEqual(before);
  });
  it('returns only the role from the active membership and reflects replacement and removal', async () => {
    const key = 'org.membership:member:' + member;
    const record = { memberAgent: member, displayName: 'private', roleAssignment: { assignedRole: 'funder' } };
    records.set(key, record);
    expect(await (await ask('pilot-app', member)).json()).toEqual({ role: 'funder' });
    records.set(key, { ...record, roleAssignment: { assignedRole: 'vetter' } });
    expect(await (await ask('pilot-app', member)).json()).toEqual({ role: 'vetter' });
    records.set(key, { ...record, endedAt: new Date().toISOString() });
    expect(await (await ask('pilot-app', member)).json()).toEqual({ role: null });
    records.delete(key);
    expect(await (await ask('pilot-app', member)).json()).toEqual({ role: null });
  });
  it('binds the role read to the registered app, governor and signed-in subject', async () => {
    records.set('org.membership:member:' + member, { memberAgent: member, roleAssignment: { assignedRole: 'funder' } });
    expect(await (await ask('pilot-app', '0x7777777777777777777777777777777777777777')).json()).toEqual({ role: null });
    expect((await ask('another-app', member)).status).toBe(403);
    expect((await ask('pilot-app', member, '0x1111111111111111111111111111111111111111')).status).toBe(403);
  });
});

describe('the workspace app reads its pinned assignment through a member', () => {
  it('binds the read to the app, workspace, admitted person and compiled digest', async () => {
    const workspace = '0x1111111111111111111111111111111111111111';
    const stateFor = (id: string) => {
      const rows = new Map<string, unknown>([['state', { grant: { ...wire('0x4444444444444444444444444444444444444444'), delegator: id } }]]);
      return { id: { name: id }, storage: { get: async (k: string) => rows.get(k), put: async (k: string, v: unknown) => rows.set(k, v) } } as unknown as DurableObjectState;
    };
    const env = withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test', BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: HOME_AUD }) as unknown as ConstructorParameters<typeof InteractionsDO>[1];
    const def = { archetypeId: 'pilot', archetypeVersion: '1', tools: [] } as unknown as AgentHarnessDefinitionV1;
    const digest = definitionDigest(def);
    const assignment = { type: 'ap.archetype-assignment.v1', definition: def, definitionDigest: digest, archetypeId: def.archetypeId, archetypeVersion: def.archetypeVersion };
    records.set('archetype.assignment', { ...assignment, ownerNote: 'private' });

    const read = async (app: string, subject: string, target: string, member: boolean, pins: string[]) => {
      const obj = new InteractionsDO(stateFor(target), env, deps);
      const presence = vi.spyOn(obj as unknown as { communityPresence: () => Promise<{ admitted: boolean }> }, 'communityPresence')
        .mockResolvedValue({ admitted: member });
      const session = await mint(signer, caip(subject), app);
      const result = await obj.fetch(new Request(`https://do.test/interactions/${target}/channels.workspacePlaybook.read`, {
        method: 'POST', body: JSON.stringify({ session, approvedDigests: pins }),
      }));
      return { status: result.status, body: await result.json(), checked: presence.mock.calls.length };
    };

    expect(await read('pilot-app', ALICE, workspace, true, [digest])).toEqual({ status: 200, body: { ok: true, record: assignment }, checked: 1 });
    expect(await read('another-app', ALICE, workspace, true, [digest])).toMatchObject({ status: 403, checked: 0 });
    expect(await read('pilot-app', ALICE, ALICE, true, [digest])).toMatchObject({ status: 403, checked: 0 });
    expect(await read('pilot-app', workspace, workspace, true, [digest])).toMatchObject({ status: 403, checked: 0 });
    expect(await read('pilot-app', ALICE, workspace, false, [digest])).toMatchObject({ status: 403, checked: 1 });
    expect(await read('pilot-app', ALICE, workspace, true, ['0x' + '1'.repeat(64)])).toMatchObject({ status: 409 });
    records.set('archetype.assignment', { ...assignment, definition: { ...def, tools: ['changed'] } });
    expect(await read('pilot-app', ALICE, workspace, true, [digest])).toMatchObject({ status: 409 });
    records.delete('archetype.assignment');
    expect(await read('pilot-app', ALICE, workspace, true, [digest])).toMatchObject({ status: 200, body: { ok: true, record: null } });
  });
});

describe('the runtime wake never hands the deployment secret to a declared URL (audit P4-5)', () => {
  it('a URL host must be https to a public name', () => {
    expect(parseRuntimeHost({ v: 1, kind: 'url', url: 'http://collector.example.test' })).toBeNull();
    expect(parseRuntimeHost({ v: 1, kind: 'url', url: 'https://127.0.0.1:8443' })).toBeNull();
    expect(parseRuntimeHost({ v: 1, kind: 'url', url: 'https://10.1.2.3' })).toBeNull();
    expect(parseRuntimeHost({ v: 1, kind: 'url', url: 'https://localhost' })).toBeNull();
    expect(parseRuntimeHost({ v: 1, kind: 'url', url: 'https://runtime.example.org' })).toEqual({ v: 1, kind: 'url', url: 'https://runtime.example.org' });
  });
  it('a URL host is woken with its member\'s own secret, never AP_RUNTIME_WAKE_SECRET', async () => {
    const auths: string[] = [];
    const f = (async (_u: string | URL | Request, init?: RequestInit) => { auths.push(new Headers(init?.headers).get('authorization') ?? ''); return new Response('{"turns":[]}'); }) as unknown as typeof fetch;
    const env = { AP_RUNTIME_WAKE_SECRET: 'DEPLOYMENT-WIDE', A2A_INTERNAL_MARKER: 'm', INTERACTIONS: { idFromName: () => 'x', get: () => ({ fetch: async () => new Response('{}') }) } } as never;
    await deliverRuntimeWake(env, { v: 1, member: ALICE, memberName: null, conversationId: 'c', messageId: 'm', host: { v: 1, kind: 'url', url: 'https://runtime.example.org' }, at: new Date().toISOString() }, f);
    expect(auths[0]).not.toContain('DEPLOYMENT-WIDE');
    expect(auths[0]).toBe(`Bearer ${await memberWakeSecret('DEPLOYMENT-WIDE', ALICE)}`);
    expect(await memberWakeSecret('DEPLOYMENT-WIDE', ALICE)).not.toBe(await memberWakeSecret('DEPLOYMENT-WIDE', '0x' + '3'.repeat(40)));
  });
});

describe('a URL host is never woken unauthenticated, nor through a redirect (audit P4-5 review)', () => {
  const wake = { v: 1, member: ALICE, memberName: null, conversationId: 'c', messageId: 'm', host: { v: 1, kind: 'url', url: 'https://runtime.example.org' }, at: new Date().toISOString() } as const;
  const baseEnv = { A2A_INTERNAL_MARKER: 'm', INTERACTIONS: { idFromName: () => 'x', get: () => ({ fetch: async () => new Response('{}') }) } };
  it('with no wake secret configured nothing is sent', async () => {
    const sent: string[] = [];
    const f = (async (u: string | URL | Request) => { sent.push(String(u)); return new Response('{"turns":[]}'); }) as unknown as typeof fetch;
    const r = await deliverRuntimeWake(baseEnv as never, wake as never, f);
    expect(sent).toHaveLength(0);
    expect(r.outcome).toBe('unreachable');
  });
  it('a redirect is not followed', async () => {
    const inits: RequestInit[] = [];
    const f = (async (_u: string | URL | Request, init?: RequestInit) => { inits.push(init ?? {}); return new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/' } }); }) as unknown as typeof fetch;
    const r = await deliverRuntimeWake({ ...baseEnv, AP_RUNTIME_WAKE_SECRET: 'S' } as never, wake as never, f);
    expect(inits[0]?.redirect).toBe('manual');
    expect(r.outcome).toBe('unreachable');
  });
});
