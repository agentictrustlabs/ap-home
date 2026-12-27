// Ring 0 spec 466 L38: a vault call's bookkeeping runs together, and nothing is written or answered before all of it
// has succeeded. The Worker's real routes over real D1 SQL and the package's real token verification; the chain is
// stubbed as in holder-binding.test.ts, and the owner's key is the development one.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { recoverAddress, serializeSignature, type Hex } from 'viem';
import { buildVaultKeyUseCaveat, buildVaultRecordScopeCaveat, hashDelegation, mintDelegationToken, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { bodyDigestHex, generateServiceMac } from '@agenticprimitives/mcp-runtime';
import { buildMacProvider } from '@agenticprimitives/key-custody';
import { canonicalize, sha256Hex } from '@agenticprimitives/key-authorization';
import { macRootOf, windowMacProvider } from '@ap-home/shared/service-mac-window';
import { putSigVerdict, putVaultKeyBindingRow } from '../src/db';
import { d1Available, migratedD1 } from './support/d1.js';

const ev = () => ({ chainId: 34348, blockNumber: 1n, blockHash: `0x${'1'.repeat(64)}`, observedAt: Date.now(), source: 'test-stub' });
let revoked = false;
const stubReader = {
  chainId: 34348,
  async verifySmartAgentSignature(i: { signer: Hex; digest: Hex; signature: Hex }) {
    const who = await recoverAddress({ hash: i.digest, signature: i.signature }).catch(() => '0x');
    return { valid: who.toLowerCase() === i.signer.toLowerCase(), deployed: true, evidence: ev() };
  },
  async isDelegationRevoked() { return { revoked, evidence: ev() }; },
  async isSessionDelegationAccepted() { return { accepted: true, evidence: ev() }; },
  async readCustodyEpoch() { return { codeClass: 'contract', custodyEpoch: 1n, evidence: ev() }; },
};
vi.mock('@agenticprimitives/chain-state', async (orig) => ({ ...(await orig<object>()), createChainAuthorityReader: () => stubReader }));
vi.mock('@agenticprimitives/chain-state-viem', async (orig) => ({ ...(await orig<object>()), createViemChainProvider: () => ({}) }));

const CHAIN = 34348, DM = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490' as const, AUD = 'urn:mcp:server:person', SECRET = '11'.repeat(32), KEK = '22'.repeat(32);
const personKey = generatePrivateKey(), person = privateKeyToAccount(personKey), session = privateKeyToAccount(generatePrivateKey());
const signed = async (d: Delegation) => ({ ...d, signature: serializeSignature(await sign({ hash: hashDelegation(d, CHAIN, DM), privateKey: personKey })) });
const owner = person.address.toLowerCase(), kmsKeyRef = `local-kek:${owner}`;

type Db = ReturnType<typeof migratedD1>;
let app: { fetch: (r: Request, e: never, c: never) => Promise<Response> }, env: Record<string, unknown>, d1: Db, later: Promise<unknown>[], tokenText: string;
/** Statements that fail, by a piece of their text. */
let broken: string | null;

beforeEach(async () => {
  vi.resetModules(); revoked = false; broken = null; later = [];
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
  app = (await import('../src/index.js')).default as never;
  d1 = migratedD1();
  const db = { ...d1.db, prepare: (sql: string) => {
    if (broken && sql.includes(broken)) { const dead = { bind: () => dead, run: async () => { throw Error('d1 down'); }, first: async () => { throw Error('d1 down'); } }; return dead; }
    return d1.db.prepare(sql);
  } } as never;
  env = { DB: db, MCP_AUDIENCE: AUD, A2A_MAC_SECRET: SECRET, CHAIN_ID: String(CHAIN), RPC_URL: 'http://rpc.invalid', DELEGATION_MANAGER: DM,
    UNIVERSAL_SIGNATURE_VALIDATOR: '0x00000000000000000000000000000000000000f1', DEMO_VAULT_LOCAL_KEK_SECRET: KEK };
  const auth = await signed({ delegator: person.address, delegate: '0x00000000000000000000000000000000000000c3', authority: ROOT_AUTHORITY, salt: 9n, signature: '0x',
    caveats: [buildVaultKeyUseCaveat({ vaultId: 'demo-mcp', kmsKeyRef, resources: ['vault:*'], classificationCeiling: 'regulated.high', ops: ['read', 'write'], noSubdelegation: true } as never)] });
  const wire = { ...auth, salt: auth.salt.toString() }, hash = await sha256Hex(canonicalize(wire));
  await putVaultKeyBindingRow(d1.db, { owner_address: owner, server_id: 'demo-mcp', vault_id: 'demo-mcp', kms_key_ref: kmsKeyRef, allowed_resources: '["vault:*"]',
    classification_ceiling: 'regulated.high', ops: '["read","write"]', expires_at: '2999-01-01T00:00:00Z', authorization_hash: hash, authorization_json: JSON.stringify(wire), authorization_digest: null } as never);
  await putSigVerdict(d1.db, `vault-key-authorization:${hash}`, CHAIN);
  const grant = await signed({ delegator: person.address, delegate: session.address, authority: ROOT_AUTHORITY, salt: 5n, signature: '0x',
    caveats: [buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:notes'], ops: ['read', 'write'] }])] });
  tokenText = (await mintDelegationToken({ iss: 't', aud: AUD, sub: person.address, delegation: grant, sessionKeyAddress: session.address, ttlSeconds: 300, usageLimit: 3 } as never,
    (message: string) => session.signMessage({ message }))).token;
});

const root = () => buildMacProvider(AUD, { backend: 'local-aes', config: { sessionSecretHex: SECRET } });
async function stamped(tool: string, args: unknown, change: Record<string, string> = {}, secret = SECRET) {
  const body = JSON.stringify({ token: tokenText, args }), at = Date.now();
  const rootKey = buildMacProvider(AUD, { backend: 'local-aes', config: { sessionSecretHex: secret } });
  const m = await generateServiceMac({ ctx: { audience: AUD, service: 'a2a-to-mcp', route: tool, bodyDigest: bodyDigestHex(body) },
    provider: windowMacProvider(rootKey, at, macRootOf({ A2A_MAC_SECRET: secret })), now: () => at });
  const headers = { 'content-type': 'application/json', 'X-A2A-Mac': m.mac, 'X-A2A-Mac-Nonce': m.nonce, 'X-A2A-Mac-Timestamp': m.timestamp, 'X-A2A-Mac-Key-Id': m.keyId, ...change };
  return async () => {
    const r = await app.fetch(new Request(`https://vault.test/tools/${tool}`, { method: 'POST', headers, body }), env as never, { waitUntil: (p: Promise<unknown>) => later.push(p) } as never);
    const out = { status: r.status, body: await r.json() as Record<string, unknown> };
    await Promise.allSettled(later);
    return out;
  };
}
const stored = () => Number((d1.sqlite.prepare("SELECT count(*) n FROM vault_objects WHERE resource = 'vault:notes'").get() as { n: number }).n);
const audited = (like: string) => Number((d1.sqlite.prepare('SELECT count(*) n FROM audit_events WHERE action LIKE ?').get(like) as { n: number }).n);

describe.skipIf(!d1Available)('one vault call, its bookkeeping together (spec 466 L38)', () => {
  it('writes and reads back, spending one use each, with every audit row there before the answer', async () => {
    const wrote = await (await stamped('set_vault_record', { recordType: 'notes', data: { x: 1 } }))();
    expect(wrote).toMatchObject({ status: 200, body: { ok: true } });
    expect(audited('mcp-runtime.service-mac.accept')).toBe(1);
    const read = await (await stamped('get_vault_record', { recordType: 'notes' }))();
    expect(read).toMatchObject({ status: 200, body: { ok: true, data: { x: 1 } } });
    expect(d1.sqlite.prepare("SELECT usage, inflight FROM token_usage WHERE jti NOT LIKE 'mac:%'").all()).toEqual([expect.objectContaining({ usage: 2, inflight: 0 })]);
  });
  it('a replayed stamp reads nothing and writes nothing', async () => {
    const write = await stamped('set_vault_record', { recordType: 'notes', data: { x: 1 } });
    expect((await write()).status).toBe(200);
    d1.sqlite.exec("DELETE FROM vault_objects");
    expect(await write()).toEqual({ status: 401, body: { error: 'service-mac rejected' } });
    expect(stored()).toBe(0);
    const read = await stamped('get_vault_record', { recordType: 'notes' });
    await read();
    const again = await read();
    expect(again).toEqual({ status: 401, body: { error: 'service-mac rejected' } });
    expect(audited('mcp-runtime.service-mac.accept')).toBe(2);
    expect(audited('mcp-runtime.service-mac.reject')).toBe(2);
  });
  it('a token past its uses is refused and writes nothing', async () => {
    for (let i = 0; i < 3; i++) expect((await (await stamped('get_vault_record', { recordType: 'notes' }))()).status).toBe(200);
    expect(await (await stamped('set_vault_record', { recordType: 'notes', data: 1 }))()).toMatchObject({ status: 401, body: { code: 'auth-failed' } });
    expect(stored()).toBe(0);
  });
  it('an audit row that cannot be written, or a revoked grant, stops the write and the answer', async () => {
    broken = 'audit_events';
    const w = await (await stamped('set_vault_record', { recordType: 'notes', data: 1 }))();
    expect(w.status).not.toBe(200);
    expect(stored()).toBe(0);
    broken = null; revoked = true;
    expect((await (await stamped('set_vault_record', { recordType: 'notes', data: 1 }))()).status).toBe(401);
    expect(stored()).toBe(0);
  });
  it('a stamp made with another secret, moved to another window, or of the other form is refused', async () => {
    expect((await (await stamped('get_vault_record', { recordType: 'notes' }, {}, '33'.repeat(32)))()).status).toBe(401);
    expect((await (await stamped('get_vault_record', { recordType: 'notes' }, { 'X-A2A-Mac-Timestamp': String(Date.now() + 1) }))()).status).toBe(401);
    expect((await (await stamped('get_vault_record', { recordType: 'notes' }, { 'X-A2A-Mac-Key-Id': 'other' }))()).status).toBe(401);
  });
  it('the key service is asked once per window, and a failure is not remembered', async () => {
    const real = root(); let asks = 0, down = true;
    const counted = { keyVersion: 'v', generateMac: async (i: never) => { asks++; if (down) throw Error('down'); return real.generateMac!(i); } } as never;
    const mac = (at: number) => windowMacProvider(counted, at, 'counted').generateMac!({ canonicalMessage: new Uint8Array([1]), service: 's', audience: 'a' } as never);
    await expect(mac(600_001)).rejects.toThrow('down');
    down = false;
    const one = await mac(600_001), two = await mac(1_199_999);
    expect(one.mac).toEqual(two.mac);
    expect(asks).toBe(2);
    expect((await mac(1_200_000)).mac).not.toEqual(one.mac);
    expect(asks).toBe(3);
  });
});
