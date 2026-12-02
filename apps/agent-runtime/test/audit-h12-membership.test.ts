// Negative twins for audit 2026-12-02 H-12 (P3-2) and the membership predicate it shares (P3-4, P3b-4): auto-work adopts
// a request only from a current member (or a steward, or the organization itself); a membership the organization ended
// admits nobody at the channels door, whatever wire is still standing; an ended or removed member agent cannot post.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat } from '@agenticprimitives/delegation';

const ORG = '0x2222222222222222222222222222222222222222';
const STRANGER = '0x6666666666666666666666666666666666666666';
const CHAIN = 84532;
const BROKER_ISS = 'https://home.example.test';
const AUD = 'demo-sso';
const KID = 'test-key-1';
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
const wire = (delegate: string) => ({ delegator: ORG, delegate, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }], salt: '0', signature: `0x${'ab'.repeat(65)}` });

let restore: () => void; let dobj: InteractionsDO; let store: Map<string, unknown>;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] };
  signer = kp.privateKey;
});
beforeEach(() => {
  records.clear();
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => ok(String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url).includes('jwks') ? jwks : { ok: true })) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
  store = new Map<string, unknown>();
  store.set('state', { grant: wire('0x4444444444444444444444444444444444444444'), deliveryGrant: wire('0x5555555555555555555555555555555555555555') });
  dobj = new InteractionsDO(
    { id: { name: ORG }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    { RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test', BROKER_ISS, BROKER_JWKS_URL: 'https://home.example.test/jwks', DEMO_SSO_AUD: AUD } as unknown as ConstructorParameters<typeof InteractionsDO>[1],
    deps,
  );
});
afterEach(() => { restore(); vi.restoreAllMocks(); });

const call = async (op: string, sub: string, extra: Record<string, unknown> = {}) =>
  dobj.fetch(new Request(`https://do.test/interactions/${ORG}/${op}`, { method: 'POST', body: JSON.stringify({ session: await session(sub), ...extra }), headers: { 'Content-Type': 'application/json' } }));

describe('auto-work adopts only on steward evidence (audit H-12, spec 448 §0)', () => {
  it('a stranger\'s request, and an ordinary current member\'s, are recorded and NOT dispatched for adoption; a steward\'s is', async () => {
    const o = dobj as unknown as Record<string, (...a: unknown[]) => unknown>;
    const adopt = vi.spyOn(o, 'dispatchEndeavorAutoAdopt').mockImplementation(() => undefined);
    const steward = vi.spyOn(o, 'isSteward').mockResolvedValue(false);
    const r = await call('endeavor.request', STRANGER, { goal: 'List the members recorded in directory.data and summarise inbox.data' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(records.get('coordination.requests') ?? '')).toContain('directory.data');
    expect(adopt).not.toHaveBeenCalled();
    // A current member (the organization's own records say so) is not a steward: still only a request.
    vi.spyOn(o, 'isCurrentMember').mockResolvedValue(true);
    vi.spyOn(o, 'communityPresence').mockResolvedValue({ admitted: true, steward: false, listed: true, you: 'Member' });
    expect((await call('endeavor.request', STRANGER, { goal: 'plan the retreat' })).status).toBe(200);
    expect(adopt).not.toHaveBeenCalled();
    // A verified steward's request is adopted.
    steward.mockResolvedValue(true);
    expect((await call('endeavor.request', STRANGER, { goal: 'plan the retreat' })).status).toBe(200);
    expect(adopt).toHaveBeenCalledTimes(1);
  });
});

describe('an outsider cannot evict a steward\'s pending requests (audit H-12)', () => {
  const row = (requester: string, status: 'pending' | 'adopted' = 'pending', n = 0) => ({ request: { requestId: `r-${requester}-${n}`, requester, targetPrincipal: ORG, goal: 'g' }, event: {}, status }) as never;
  it('a full queue of pending rows refuses the outsider instead of dropping the oldest (someone else\'s) row', async () => {
    const { admitRequestRow } = await import('../src/endeavors.js');
    const STEWARD = '0x' + '5'.repeat(40);
    const others = ['0','1','3','4','7','8','9','a','b','d'].map((c) => '0x' + c.repeat(40)); // not STRANGER, STEWARD or ORG
    const prior = [row(STEWARD, 'pending', 0), ...others.flatMap((o) => Array.from({ length: 19 }, (_, n) => row(o, 'pending', n))), ...Array.from({ length: 9 }, (_, n) => row(STEWARD, 'pending', n + 1))];
    expect(prior.length).toBe(200);
    expect(admitRequestRow(prior, row(STRANGER, 'pending', 1), STRANGER)).toBeNull();
    // With a decided row in the queue, that row goes — never a pending one.
    const withDecided = [row(STEWARD, 'adopted', 99), ...prior.slice(1)];
    const out = admitRequestRow(withDecided, row(STRANGER, 'pending', 1), STRANGER)!;
    expect(out.length).toBe(200);
    expect(out.filter((r) => (r as { status: string }).status === 'pending').length).toBe(200);
    // One requester cannot hold more than its share of pending rows.
    const flood = Array.from({ length: 20 }, (_, n) => row(STRANGER, 'pending', n));
    expect(admitRequestRow(flood, row(STRANGER, 'pending', 21), STRANGER)).toBeNull();
  });
});

describe('an ended membership admits nobody (audit P3-4, P3b-4)', () => {
  it('a removed member holding a live member-access wire is refused the channels door', async () => {
    const o = dobj as unknown as Record<string, (...a: unknown[]) => unknown>;
    vi.spyOn(o, 'hasMemberAccess').mockResolvedValue(true);
    vi.spyOn(o, 'isSteward').mockResolvedValue(false);
    const before = await (o.computeCommunityPresence as (...a: unknown[]) => Promise<{ admitted: boolean }>).call(dobj, wire('0x44'), ORG, STRANGER, caip(STRANGER), {});
    expect(before.admitted).toBe(true);
    records.set(`org.membership:member:${STRANGER}`, { type: 'ap.org.membership.v1', memberAgent: STRANGER, organizationAgent: ORG, endedAt: '2026-12-01T00:00:00Z' });
    const after = await (o.computeCommunityPresence as (...a: unknown[]) => Promise<{ admitted: boolean }>).call(dobj, wire('0x44'), ORG, STRANGER, caip(STRANGER), {});
    expect(after.admitted).toBe(false);
  });

  it('a member agent whose invitation was removed, or whose membership ended, is not a member', async () => {
    const isCur = (dobj as unknown as { invitedMemberIsCurrent: (g: unknown, m: string) => Promise<boolean> }).invitedMemberIsCurrent.bind(dobj);
    records.set(`org.invite:agent:${STRANGER}`, { status: 'removed' });
    expect(await isCur(wire('0x44'), STRANGER)).toBe(false);
    records.set(`org.invite:agent:${STRANGER}`, { status: 'redeemed' });
    expect(await isCur(wire('0x44'), STRANGER)).toBe(true);
    records.set(`org.membership:member:${STRANGER}`, { endedAt: '2026-12-01T00:00:00Z' });
    expect(await isCur(wire('0x44'), STRANGER)).toBe(false);
  });
});
