// Paul Martel's advisory PR #2 gaps that apply to GCID (2026-11-20): (a) the authorization must name THIS vault's key;
// (b) a stored authorization cannot be replayed to revive a revoked binding or to push its expiry later.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildVaultKeyUseCaveat, hashDelegation } from '@agenticprimitives/delegation';
import { migratedD1 } from './support/d1.js';
import { canonicalize, sha256Hex } from '@agenticprimitives/key-authorization';
import { verifyAndStoreBinding, type VaultKeyEnv } from '../src/vault-key';

const OWNER = '0x6239a50bf724eae48e2d86af5df21ba294c27330';
const KEY = '0x0000000000000000000000000000000000000abc';
const grant = { vaultId: 'vault-1', kmsKeyRef: 'kek-1', resources: ['vault:profile'], classificationCeiling: 'confidential', ops: ['read'], noSubdelegation: true };
const authorization = (over: Record<string, unknown> = {}) => ({
  delegator: OWNER, delegate: KEY, authority: '0x' + '00'.repeat(32),
  caveats: [buildVaultKeyUseCaveat(grant)], salt: 12345n, signature: '0xc0ffee', ...over,
}) as never;
const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const input = (over: Record<string, unknown> = {}) => ({
  owner: OWNER, vaultId: 'vault-1', kmsKeyRef: 'kek-1', allowedResources: ['vault:profile'], classificationCeiling: 'confidential',
  ops: ['read'] as ('read' | 'write')[], expiresAt: days(30), authorization: authorization(), ...over,
});
async function hashOf(auth: Record<string, unknown>): Promise<string> {
  return (await sha256Hex(canonicalize({ ...auth, salt: String(auth.salt) } as never))) as string;
}

/** A real D1 (every migration) holding `prior` as the stored binding for OWNER — and, for a revoked prior, the
 *  revocation of its signed digest (what /custody/vault-key/revoke records). `puts` reads back what bind stored. */
function world(prior: Record<string, unknown> | null, serverKey?: string) {
  const { db: DB, sqlite } = migratedD1();
  if (prior) {
    sqlite.prepare(`INSERT INTO vault_key_bindings (owner_address, server_id, vault_id, kms_key_ref, allowed_resources, classification_ceiling, ops, expires_at, authorization_json, authorization_hash, authorization_digest, revoked_at)
      VALUES (?, 'home-vault-test', 'vault-1', 'kek-1', '[]', 'confidential', '[]', ?, '{}', ?, ?, ?)`).run(OWNER, String(prior.expires_at), String(prior.authorization_hash), String(prior.authorization_digest ?? ''), (prior.revoked_at as string | null) ?? null);
    if (prior.revoked_at && prior.authorization_digest) sqlite.prepare(`INSERT INTO vault_key_revocations (auth_digest, owner_address, server_id) VALUES (?, ?, 'home-vault-test')`).run(String(prior.authorization_digest), OWNER);
  }
  const puts = {
    get length() { return Number((sqlite.prepare(`SELECT count(*) AS n FROM vault_key_bindings WHERE revoked_at IS NULL`).get() as { n: number }).n); },
    expiresAt: () => (sqlite.prepare(`SELECT expires_at FROM vault_key_bindings WHERE owner_address = ?`).get(OWNER) as { expires_at: string } | undefined)?.expires_at,
  };
  vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? '{}');
    // The validator answers "signed"; the DelegationManager answers "not revoked".
    // aims-w2 H4: the owner is a contract (code read first), and ITS isValidSignature answers the magic value.
    const one = (r: { id: number; method: string; params?: Array<{ to?: string; data?: string }> }) => ({ jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? '0x6e1f' : r.method === 'eth_getCode' ? '0x6001' : r.params?.[0]?.data?.startsWith('0x1626ba7e') ? '0x1626ba7e' + '00'.repeat(28) : '0x' + (r.params?.[0]?.to?.toLowerCase() === '0x' + '11'.repeat(20) ? '0' : '1').padStart(64, '0') });
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
  });
  const env = {
    DB, RPC_URL: 'https://rpc.example.test', CHAIN_ID: '28191', DELEGATION_MANAGER: '0x' + '11'.repeat(20),
    UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '22'.repeat(20), TIMESTAMP_ENFORCER: '0x' + '33'.repeat(20), VAULT_SERVER_ID: 'home-vault-test', ...(serverKey ? { VAULT_KEY_SERVER_DELEGATE: serverKey } : {}),
  } as unknown as VaultKeyEnv;
  return { env, puts };
}
const digestOf = (auth: never) => hashDelegation(auth, 28191, ('0x' + '11'.repeat(20)) as never);
afterEach(() => vi.unstubAllGlobals());

describe('(a) the authorization names this vault', () => {
  it('refuses an authorization signed for another server key', async () => {
    const w = world(null, '0x' + 'de'.repeat(20));
    expect(await verifyAndStoreBinding(w.env, input())).toEqual({ ok: false, reason: "the authorization's delegate is not this vault's key" });
    expect(w.puts).toHaveLength(0);
  });
  it('binds when the delegate is this vault (any case)', async () => {
    const w = world(null, KEY.toUpperCase().replace('0X', '0x'));
    expect(await verifyAndStoreBinding(w.env, input())).toEqual({ ok: true });
  });
  it('is not enforced where the vault key is not configured (generation 3)', async () => {
    const w = world(null);
    expect(await verifyAndStoreBinding(w.env, input())).toEqual({ ok: true });
  });
});

describe('(b) no replay of a stored authorization', () => {
  it('refuses to revive a revoked binding with the same authorization', async () => {
    const h = await hashOf(authorization() as never);
    const w = world({ authorization_hash: h, authorization_digest: digestOf(authorization()), revoked_at: '2026-11-20 00:00:00', expires_at: days(10) });
    expect(await verifyAndStoreBinding(w.env, input())).toEqual({ ok: false, reason: 'this authorization was revoked; sign a new one' });
    expect(w.puts).toHaveLength(0);
  });
  it('keeps the stored expiry when the same authorization is sent with a later one', async () => {
    const h = await hashOf(authorization() as never);
    const stored = days(10);
    const w = world({ authorization_hash: h, authorization_digest: digestOf(authorization()), revoked_at: null, expires_at: stored });
    expect(await verifyAndStoreBinding(w.env, input({ expiresAt: days(300) }))).toEqual({ ok: true });
    expect(w.puts.expiresAt()).toBe(stored);
  });
  it('a NEW signed authorization replaces a revoked one', async () => {
    const w = world({ authorization_hash: 'something-else', authorization_digest: '0x' + 'ee'.repeat(32), revoked_at: '2026-11-20 00:00:00', expires_at: days(10) });
    const later = days(60);
    expect(await verifyAndStoreBinding(w.env, input({ expiresAt: later, authorization: authorization({ salt: 999n }) }))).toEqual({ ok: true });
    expect(w.puts.expiresAt()).toBe(later);
  });
});
