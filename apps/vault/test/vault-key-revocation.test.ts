// A withdrawn vault-key authorization stays withdrawn (audit P1-3, the reviewer's blocking concern).
//
// Revocation is keyed on what the owner SIGNED (the authorization's EIP-712 digest), not on a hash of its wire form —
// a wire that differs only in fields nobody signed is the same authorization. A revoked digest is never served, whatever
// order a bind and a revoke land in. The revoke proof names the binding it withdraws and a one-time nonce, so it cannot
// withdraw a replacement binding or be replayed. Bind checks every signed timestamp bound and refuses when this vault
// cannot recognise one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVaultKeyUseCaveat, buildCaveat, encodeTimestampTerms, hashDelegation } from '@agenticprimitives/delegation';
import { verifyAndStoreBinding, type VaultKeyEnv } from '../src/vault-key';
import { getVaultKeyBindingRow, putVaultKeyBindingRow } from '../src/db';
import { migratedD1, d1Available } from './support/d1.js';

const OWNER = '0x6239a50bf724eae48e2d86af5df21ba294c27330';
const DM = '0x' + '11'.repeat(20);
const USV = '0x' + '22'.repeat(20);
const TS = '0x' + '33'.repeat(20);
const SERVER = 'home-vault-test';
const grant = { vaultId: 'vault-1', kmsKeyRef: 'kek-1', resources: ['vault:profile'], classificationCeiling: 'confidential', ops: ['read'], noSubdelegation: true };
const authorization = (salt = 777n, extra: unknown[] = [], over: Record<string, unknown> = {}) => ({
  delegator: OWNER, delegate: '0x0000000000000000000000000000000000000abc', authority: '0x' + '00'.repeat(32),
  caveats: [buildVaultKeyUseCaveat(grant), ...extra], salt, signature: '0xc0ffee', ...over,
}) as never;
const digestOf = (a: never) => hashDelegation(a, 28191, DM as never);

let chain: { signed: boolean; revoked: boolean };
let env: VaultKeyEnv;
beforeEach(() => {
  chain = { signed: true, revoked: false };
  vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? '{}');
    const one = (r: { id: number; method: string; params?: Array<{ to?: string; data?: string }> }) => {
      if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0x6e1f' };
      if (r.method === 'eth_getCode') return { jsonrpc: '2.0', id: r.id, result: '0x6001' }; // aims-w2 H4: the owner is a contract; its class is read first
      const to = r.params?.[0]?.to?.toLowerCase();
      const yes = to === DM ? chain.revoked : chain.signed;
      if (r.params?.[0]?.data?.startsWith('0x1626ba7e')) return { jsonrpc: '2.0', id: r.id, result: (yes ? '0x1626ba7e' : '0xffffffff') + '00'.repeat(28) }; // the owner's own isValidSignature
      return { jsonrpc: '2.0', id: r.id, result: '0x' + (yes ? '1' : '0').padStart(64, '0') };
    };
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
  });
  env = { DB: migratedD1().db, RPC_URL: 'https://rpc.example.test', CHAIN_ID: '28191', DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: USV, TIMESTAMP_ENFORCER: TS, VAULT_SERVER_ID: SERVER } as unknown as VaultKeyEnv;
});
afterEach(() => vi.unstubAllGlobals());

const bind = (auth: never = authorization(), e: VaultKeyEnv = env) => verifyAndStoreBinding(e, {
  owner: OWNER, vaultId: 'vault-1', kmsKeyRef: 'kek-1', allowedResources: ['vault:profile'], classificationCeiling: 'confidential',
  ops: ['read'], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), authorization: auth,
});
const revoke = async (body: Record<string, unknown>) => {
  vi.resetModules();
  const app = (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> };
  return app.fetch(new Request('https://mcp.test/custody/vault-key/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env as never);
};
const proofFor = (auth: never, nonce = crypto.randomUUID()) => ({ owner: OWNER, issuedAt: Math.floor(Date.now() / 1000), proof: '0xabcd', authorizationDigest: digestOf(auth), nonce });

describe.skipIf(!d1Available)('a withdrawn vault-key authorization cannot be restored (audit P1-3)', () => {
  it('an equivalent wire of a revoked authorization (only unsigned fields differ) does not bind again (audit P1-3)', async () => {
    expect(await bind()).toEqual({ ok: true });
    expect((await revoke(proofFor(authorization()))).status).toBe(200);
    const equivalent = authorization(777n, [], { caveats: [{ ...buildVaultKeyUseCaveat(grant), args: '0x01' }] });
    expect(await bind(equivalent)).toMatchObject({ ok: false });
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER)).toBeNull();
  });

  it('an upsert that was already in flight when the revoke landed does not revive it (audit P1-3)', async () => {
    expect(await bind()).toEqual({ ok: true });
    const row = (await getVaultKeyBindingRow(env.DB, OWNER, SERVER))!;
    expect((await revoke(proofFor(authorization()))).status).toBe(200);
    // The bind that checked before the revoke now writes its row.
    await putVaultKeyBindingRow(env.DB, { ...row, authorization_digest: digestOf(authorization()) } as never).catch(() => {});
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER)).toBeNull();
  });

  it('a revoke proof withdraws only the binding it names, once (audit P1-3)', async () => {
    expect(await bind()).toEqual({ ok: true });
    const first = proofFor(authorization());
    expect((await revoke(first)).status).toBe(200);
    // The owner binds a NEW authorization; the earlier proof, replayed inside its freshness window, must not touch it.
    const next = authorization(888n);
    expect(await bind(next)).toEqual({ ok: true });
    expect((await revoke(first)).status).toBe(401);
    expect((await revoke({ ...first, nonce: crypto.randomUUID() })).status).toBe(409);
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER)).not.toBeNull();
    // A proof naming the live binding withdraws it.
    expect((await revoke(proofFor(next))).status).toBe(200);
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER)).toBeNull();
  });

  it('a revoke without the binding digest and a nonce is refused', async () => {
    expect(await bind()).toEqual({ ok: true });
    expect((await revoke({ owner: OWNER, issuedAt: Math.floor(Date.now() / 1000), proof: '0xabcd' })).status).toBe(400);
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER)).not.toBeNull();
  });
});

describe.skipIf(!d1Available)('bind checks every signed timestamp bound (audit P1-3)', () => {
  const now = Math.floor(Date.now() / 1000);
  it('refuses when a second timestamp caveat has already ended', async () => {
    const auth = authorization(1n, [buildCaveat(TS as never, encodeTimestampTerms(0, now + 86_400)), buildCaveat(TS as never, encodeTimestampTerms(0, now - 60))]);
    expect(await bind(auth)).toMatchObject({ ok: false });
  });
  it('refuses an authorization not yet valid', async () => {
    const auth = authorization(2n, [buildCaveat(TS as never, encodeTimestampTerms(now + 3600, now + 86_400))]);
    expect(await bind(auth)).toMatchObject({ ok: false });
  });
  it('refuses rather than skipping when this vault has no timestamp enforcer configured', async () => {
    const auth = authorization(3n, [buildCaveat(TS as never, encodeTimestampTerms(0, now - 60))]);
    expect(await bind(auth, { ...env, TIMESTAMP_ENFORCER: '' } as VaultKeyEnv)).toMatchObject({ ok: false });
  });
});
