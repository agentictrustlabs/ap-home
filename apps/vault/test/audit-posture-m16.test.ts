// AIMS M16 (spec 450 §9.1) — every vault audit event carries the POSTURE of its request: the chain reads the request
// rested on, collected from the readers the vault already calls (no new read), stored in `context_json` under `posture`.
// Real: the vault Worker's routes (`/tools/get_pii`), its middleware, `vaultChainReaders`, the estate observation cache,
// the guardrail + D1 sinks, the retention job's own audit row, and the D1 schema (every migration, over node:sqlite).
// Stand-ins: the chain client's answers (block 4242), the vault key and the key-release decision (not under test).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { recoverAddress, serializeSignature, type Hex } from 'viem';
import { buildCaveat, buildMcpToolScopeCaveat, encodeTimestampTerms, hashDelegation, mintDelegationToken, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { generateServiceMac, bodyDigestHex } from '@agenticprimitives/mcp-runtime';
import { buildMacProvider } from '@agenticprimitives/key-custody';
import { buildEvent } from '@agenticprimitives/audit';
import { migratedD1, d1Available } from './support/d1.js';
import { withPostureScope, noteObservation, currentPosture, withPosture, MAX_OBSERVATIONS } from '../src/audit-posture.js';
import { createD1AuditSink } from '../src/db.js';

const BLOCK = 4242n;
const ev = () => ({ chainId: 34348, blockNumber: BLOCK, blockHash: `0x${'4'.repeat(64)}`, observedAt: Date.now(), source: 'faithnet-rpc' });
vi.mock('@agenticprimitives/chain-state', async (orig) => ({ ...(await orig<object>()), createChainAuthorityReader: () => ({
  chainId: 34348,
  async verifySmartAgentSignature(i: { signer: Hex; digest: Hex; signature: Hex }) {
    const who = await recoverAddress({ hash: i.digest, signature: i.signature }).catch(() => '0x');
    return { valid: who.toLowerCase() === i.signer.toLowerCase(), deployed: true, evidence: ev() };
  },
  async isDelegationRevoked() { return { revoked: false, evidence: ev() }; },
  async isSessionDelegationAccepted() { return { accepted: true, evidence: ev() }; },
  async readCustodyEpoch() { return { codeClass: 'contract', custodyEpoch: 7n, evidence: ev() }; },
}) }));
vi.mock('@agenticprimitives/chain-state-viem', async (orig) => ({ ...(await orig<object>()), createViemChainProvider: () => ({}) }));
vi.mock('../src/vault-key', async (orig) => ({
  ...(await orig<object>()),
  resolvePersonVault: async () => ({ authorization: {}, binding: {}, vault: { read: async () => ({ data: { full_name: 'x' } }) } }),
}));
vi.mock('../src/kas', async (orig) => ({ ...(await orig<object>()), authorizeDecrypt: async () => ({ decision: 'allow', releasedFields: undefined, grantId: 'g', jti: 'j' }) }));

const CHAIN = 34348;
const DM = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490' as const;
const AUD = 'urn:mcp:server:person';
const MAC_SECRET = '11'.repeat(32);
const ownerKey = generatePrivateKey();
const owner = privateKeyToAccount(ownerKey);
const session = privateKeyToAccount(generatePrivateKey());

async function tokenFor(tool: string): Promise<string> {
  const d: Delegation = { delegator: owner.address, delegate: session.address, authority: ROOT_AUTHORITY, caveats: [buildCaveat('0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293', encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600)), buildMcpToolScopeCaveat([tool])], salt: BigInt(Math.floor(Math.random() * 1e9)), signature: '0x' };
  const signed = { ...d, signature: serializeSignature(await sign({ hash: hashDelegation(d, CHAIN, DM), privateKey: ownerKey })) };
  return (await mintDelegationToken({ iss: 't', aud: AUD, sub: owner.address, delegation: signed, sessionKeyAddress: session.address, ttlSeconds: 300, usageLimit: 10 } as never, (message: string) => session.signMessage({ message }))).token;
}

let env: Record<string, unknown>;
let sqlite: ReturnType<typeof migratedD1>['sqlite'];
beforeEach(() => {
  const d = migratedD1();
  sqlite = d.sqlite;
  env = {
    DB: d.db, MCP_AUDIENCE: AUD, A2A_MAC_SECRET: MAC_SECRET, CHAIN_ID: String(CHAIN), RPC_URL: 'http://rpc.invalid',
    DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: '0x00000000000000000000000000000000000000f1', ESTATE_ID: 'faithnet',
    TIMESTAMP_ENFORCER: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293', VALUE_ENFORCER: '0x147Bfc8736cC01566896442dac46499987C21E0d',
    ALLOWED_TARGETS_ENFORCER: '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088', ALLOWED_METHODS_ENFORCER: '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e',
  };
});
async function app() {
  vi.resetModules();
  return (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> };
}
async function post(tool: string, macHeaders = true) {
  const a = await app();
  const raw = JSON.stringify({ token: await tokenFor(tool), args: {} });
  const mac = await generateServiceMac({
    ctx: { audience: AUD, service: 'a2a-to-mcp', route: tool, bodyDigest: bodyDigestHex(raw) },
    provider: buildMacProvider(AUD, { backend: 'local-aes', config: { sessionSecretHex: MAC_SECRET } }),
  });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (macHeaders) Object.assign(headers, { 'X-A2A-Mac': mac.mac, 'X-A2A-Mac-Nonce': mac.nonce, 'X-A2A-Mac-Timestamp': mac.timestamp, 'X-A2A-Mac-Key-Id': mac.keyId });
  const r = await a.fetch(new Request(`https://mcp.test/tools/${tool}`, { method: 'POST', headers, body: raw }), env as never);
  return (await r.json().catch(() => ({}))) as Record<string, unknown>;
}
type Stored = { action: string; posture?: Record<string, unknown> };
const stored = (): Stored[] => (sqlite.prepare('SELECT action, context_json FROM audit_events ORDER BY rowid').all() as Array<{ action: string; context_json: string | null }>)
  .map((r) => ({ action: r.action, posture: r.context_json ? (JSON.parse(r.context_json) as { posture?: Record<string, unknown> }).posture : undefined }));

describe.skipIf(!d1Available)('M16 — vault audit events carry the posture of their request', () => {
  it('a delegated read: every stored event has a posture, and the chain reads it rested on name block 4242 on faithnet-rpc', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = await post('get_pii');
    quiet.mockRestore();
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const rows = stored();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.posture, r.action).toMatchObject({ scope: 'request' });
    // Review F2: the FULL posture is on the decision row (the delegation verified on those reads); the later rows of the
    // same call cite it by `postureRef` and carry counts only.
    const release = rows.find((r) => r.action === 'delegation.verify.accept')!;
    expect(release.posture).toMatchObject({ basis: 'chain-reads', chainId: 34348 });
    const later = rows.find((r) => r.action === 'key_release.approved')!;
    expect(later.posture).toEqual({ scope: 'request', basis: 'chain-reads', observations: release.posture!.observations, postureRef: release.posture!.postureRef, full: false });
    expect(String(release.posture!.postureRef)).toMatch(/^[0-9a-f]{32}$/);
    expect(Number(release.posture!.observations)).toBeGreaterThan(0);
    const kinds = Object.entries(release.posture!).filter(([k]) => /^o\d+\.kind$/.test(k)).map(([, v]) => v);
    expect(kinds).toEqual(expect.arrayContaining(['signature']));
    const blocks = Object.entries(release.posture!).filter(([k]) => /^o\d+\.block$/.test(k)).map(([, v]) => v);
    expect(blocks).toContain(String(BLOCK));
    expect(release.posture!.source).toBe('faithnet-rpc');
    // Compact: no block hash, subject or digest is stored per read.
    expect(Object.keys(release.posture!).some((k) => /blockHash|subject|digest/.test(k))).toBe(false);
  });

  it('NEGATIVE TWIN: a request refused before any chain read carries posture observations 0, basis none — never another request\'s reads', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await post('get_pii'); // a request that DID read the chain, first (same isolate's module state is reset per post)
    const before = stored().length;
    const out = await post('get_pii', false);
    quiet.mockRestore();
    expect(out.error).toBe('service-mac headers required');
    const refusal = stored().slice(before).find((r) => r.action === 'mcp-runtime.service-mac.reject')!;
    expect(refusal.posture).toEqual({ scope: 'request', basis: 'none', observations: 0 });
  });

  it('an event written outside any request (the retention job\'s row) says so: scope no-request', async () => {
    await withPosture(createD1AuditSink(env.DB as D1Database)).write(buildEvent({ action: 'vault.audit-retention.ran', outcome: 'success', actor: { type: 'service', id: 'audit-retention' } }));
    expect(stored().at(-1)!.posture).toEqual({ scope: 'no-request', basis: 'none', observations: 0 });
  });
});

describe('the collector', () => {
  it('concurrent requests never share reads', async () => {
    const seen: Record<string, unknown>[] = [];
    const req = (block: number) => withPostureScope(async () => {
      await new Promise((r) => setTimeout(r, block % 7));
      noteObservation({ kind: 'revocation', chainId: 1, block, source: 's', at: 1, answer: false });
      await new Promise((r) => setTimeout(r, 3));
      seen.push(currentPosture());
    });
    await Promise.all([1, 2, 3, 4, 5].map(req));
    for (const p of seen) { expect(p.observations).toBe(1); }
    expect(new Set(seen.map((p) => p['o0.block'])).size).toBe(5);
  });
  it('lists at most MAX_OBSERVATIONS reads and says when it stops (the true count kept)', async () => {
    const p = await withPostureScope(async () => {
      for (let i = 0; i < MAX_OBSERVATIONS + 3; i++) noteObservation({ kind: 'signature', chainId: 1, block: i, source: 's', at: 1, answer: true, derivation: 'derived', custodyEpoch: 2n });
      return currentPosture();
    });
    expect(p.observations).toBe(MAX_OBSERVATIONS + 3);
    expect(p.truncated).toBe(true);
    expect(p[`o${MAX_OBSERVATIONS}.kind`]).toBeUndefined();
    expect(p['o0.custodyEpoch']).toBe('2');
    // the byte cost the D1 pays for a full posture (faithnet is at its cap): bounded
    expect(JSON.stringify(p).length).toBeLessThan(1100);
  });
});

describe.skipIf(!d1Available)('M16 on /health — what a live gate reads without a credential', () => {
  const health = async () => (await (await (await app()).fetch(new Request('https://mcp.test/health'), env as never)).json()) as { auditPosture: Record<string, unknown> };
  it('after a delegated read: the newest rows carry posture, rested on chain reads, and only KEY NAMES are shown', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    await post('get_pii');
    quiet.mockRestore();
    const h = await health();
    expect(h.auditPosture.rows).toBeGreaterThan(0);
    expect(h.auditPosture.withPosture).toBe(h.auditPosture.rows);
    expect(Number(h.auditPosture.withObservations)).toBeGreaterThan(0);
    expect(h.auditPosture.keys).toEqual(expect.arrayContaining(['observations', 'scope', 'o*.kind', 'o*.block']));
    const text = JSON.stringify(h.auditPosture);
    expect(text).not.toContain(String(BLOCK)); // never a value
    expect(text).not.toContain('faithnet-rpc');
  });
  it('NEGATIVE TWIN: rows written without a posture (the pre-M16 shape) are counted as such — the field does not pass anything', async () => {
    sqlite.prepare(`INSERT INTO audit_events (id, timestamp, action, outcome, context_json) VALUES (?, ?, 'legacy.event', 'success', '{"resource":"x"}')`).run('legacy-1', new Date().toISOString());
    const h = await health();
    expect(h.auditPosture).toMatchObject({ rows: 1, withPosture: 0, withObservations: 0 });
  });
});

describe('review F2 / F8 (2026-12-04)', () => {
  it('F2: full posture once per observation set; later rows cite it; a NEW read makes the next row full again', async () => {
    const { withPostureScope, withPosture, noteObservation } = await import('../src/audit-posture.js');
    const got: Array<Record<string, unknown>> = [];
    const sink = withPosture({ async write(e: { posture?: Record<string, unknown> }) { got.push(e.posture!); } } as never) as { write(e: unknown): Promise<void> };
    const ev = (n: string) => ({ id: n, timestamp: '', action: n, outcome: 'success' });
    await withPostureScope(async () => {
      noteObservation({ kind: 'revocation', chainId: 34348, block: 1n, source: 'rpc', at: 1, answer: false });
      await sink.write(ev('decision')); await sink.write(ev('after-1')); await sink.write(ev('after-2'));
      noteObservation({ kind: 'signature', chainId: 34348, block: 2n, source: 'rpc', at: 2, answer: true });
      await sink.write(ev('after-new-read'));
    });
    expect(got[0]).toMatchObject({ 'o0.kind': 'revocation' });
    expect(got[1]).toEqual({ scope: 'request', basis: 'chain-reads', observations: 1, postureRef: got[0]!.postureRef, full: false });
    expect(got[2]!.full).toBe(false);
    expect(got[3]).toMatchObject({ 'o1.kind': 'signature' });
    expect(got[3]!.postureRef).not.toBe(got[0]!.postureRef);
    // bytes: the compact row is a fraction of the full one
    expect(JSON.stringify(got[1]).length).toBeLessThan(JSON.stringify(got[0]).length);
  });
  it('F8: /health.auditPosture rounds the newest row\'s time to the hour and has no exact timestamp', async () => {
    const { postureHealth, resetPostureHealthCache } = await import('../src/audit-posture.js');
    resetPostureHealthCache();
    const db = { prepare: () => ({ all: async () => ({ results: [{ timestamp: '2026-12-04T13:47:22.123Z', context_json: JSON.stringify({ posture: { scope: 'request', basis: 'none', observations: 0 } }) }] }) }) } as never;
    const h = await postureHealth(db, 0);
    expect(h.newestHour).toBe('2026-12-04T13:00Z');
    expect(JSON.stringify(h)).not.toContain('47:22');
  });
});
