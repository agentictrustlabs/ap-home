// The vault-key authorization lasts as long as the chain says it does (audit P1-3 / P1-home-vault-3).
//
// It used to be pinned at bind time and never asked about again: a revoked authorization, or one whose signing
// credential a recovery retired, kept licensing this host to unwrap the person's records until an unsigned expiry up
// to 400 days out, and no route could withdraw it. Now: a use re-asks the chain (signature still valid AND hash not
// revoked) once the verdict term (SIG_VERDICT_TTL_SECONDS, the delegation-signature term) has passed; the owner can
// withdraw the binding (`/custody/vault-key/revoke`, proof of control); a signed validity window bounds the expiry.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVaultKeyUseCaveat, buildCaveat, encodeTimestampTerms, hashDelegation } from '@agenticprimitives/delegation';
import { canonicalize, sha256Hex } from '@agenticprimitives/key-authorization';
import { buildVaultKeyVerifier, verifyAndStoreBinding, type VaultKeyEnv } from '../src/vault-key';
import { getVaultKeyBindingRow, SIG_VERDICT_TTL_SECONDS } from '../src/db';
import { migratedD1, d1Available } from './support/d1.js';

const OWNER = '0x6239a50bf724eae48e2d86af5df21ba294c27330';
const DM = '0x' + '11'.repeat(20);
const USV = '0x' + '22'.repeat(20);
const TS = '0x' + '33'.repeat(20);
const grant = { vaultId: 'vault-1', kmsKeyRef: 'kek-1', resources: ['vault:profile'], classificationCeiling: 'confidential', ops: ['read'], noSubdelegation: true };
const authorization = (extra: unknown[] = []) => ({
  delegator: OWNER, delegate: '0x0000000000000000000000000000000000000abc', authority: '0x' + '00'.repeat(32),
  caveats: [buildVaultKeyUseCaveat(grant), ...extra], salt: 777n, signature: '0xc0ffee',
}) as never;

let chain: { signed: boolean; revoked: boolean; calls: number };
function stubChain() {
  vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? '{}');
    const one = (r: { id: number; method: string; params?: Array<{ to?: string }> }) => {
      if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0x6e1f' };
      if (r.method === 'eth_getCode') return { jsonrpc: '2.0', id: r.id, result: '0x6001' }; // aims-w2 H4: the owner is a contract (its class is read first, not counted as a verdict read)
      chain.calls++;
      const to = r.params?.[0]?.to?.toLowerCase();
      const yes = to === DM ? chain.revoked : chain.signed;
      // the owner's OWN isValidSignature (selector 0x1626ba7e) answers the magic value
      if ((r.params?.[0] as { data?: string } | undefined)?.data?.startsWith('0x1626ba7e')) return { jsonrpc: '2.0', id: r.id, result: (yes ? '0x1626ba7e' : '0xffffffff') + '00'.repeat(28) };
      return { jsonrpc: '2.0', id: r.id, result: '0x' + (yes ? '1' : '0').padStart(64, '0') };
    };
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
  });
}

let sqlite: ReturnType<typeof migratedD1>['sqlite'];
let env: VaultKeyEnv;
beforeEach(() => {
  chain = { signed: true, revoked: false, calls: 0 };
  stubChain();
  const d = migratedD1();
  sqlite = d.sqlite;
  env = { DB: d.db, RPC_URL: 'https://rpc.example.test', CHAIN_ID: '28191', DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: USV, TIMESTAMP_ENFORCER: TS, VAULT_SERVER_ID: 'home-vault-test' } as unknown as VaultKeyEnv;
});
afterEach(() => vi.unstubAllGlobals());

async function useOnce(auth = authorization()): Promise<boolean> {
  const authorizationHash = await sha256Hex(canonicalize({ ...(auth as object), salt: '777' } as never));
  const binding = {
    type: 'VaultKeyBindingV1', vaultId: 'vault-1', ownerPersonSA: OWNER, kmsKeyRef: 'kek-1', allowedServerId: 'home-vault-test',
    allowedResources: ['vault:profile'], classificationCeiling: 'confidential', ops: ['read'], expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    rotationPolicy: { mode: 'manual', retainPriorKeys: true }, noSubdelegation: true, authorizationRef: 'urn:x', authorizationHash,
  } as never;
  const v = await buildVaultKeyVerifier(env).verify({
    authorization: auth, binding,
    request: { vaultId: 'vault-1', ownerPersonSA: OWNER, serverId: 'home-vault-test', resource: 'vault:profile', op: 'read', classification: 'confidential' },
    now: new Date(),
  });
  return v.ok;
}

describe.skipIf(!d1Available)('the vault-key authorization is re-verified on chain (audit P1-3)', () => {
  it('refuses the bound authorization once its hash is revoked on the DelegationManager (audit P1-3)', async () => {
    chain.revoked = true;
    expect(await useOnce()).toBe(false);
  });

  it('refuses it once the chain no longer accepts its signature — a recovery retired the credential (audit P1-3)', async () => {
    chain.signed = false;
    expect(await useOnce()).toBe(false);
  });

  it('accepts it while the chain does, remembers that for one verdict term, then asks again (audit P1-3)', async () => {
    expect(await useOnce()).toBe(true);
    const asked = chain.calls;
    expect(asked).toBeGreaterThan(0);
    chain.revoked = true;              // revoked after the verdict was taken …
    expect(await useOnce()).toBe(true); // … within the term the remembered verdict stands, with no chain read
    expect(chain.calls).toBe(asked);
    sqlite.prepare("UPDATE delegation_sig_verdicts SET verified_at = datetime('now', ?)").run(`-${SIG_VERDICT_TTL_SECONDS + 1} seconds`);
    expect(await useOnce()).toBe(false); // … and once it has passed, the chain's answer wins
  });

  it('bounds the stored expiry by the validity window the owner signed (audit P1-3)', async () => {
    const signedUntil = Math.floor(Date.now() / 1000) + 7 * 86_400;
    const auth = authorization([buildCaveat(TS as never, encodeTimestampTerms(0, signedUntil))]);
    const r = await verifyAndStoreBinding(env, {
      owner: OWNER, vaultId: 'vault-1', kmsKeyRef: 'kek-1', allowedResources: ['vault:profile'], classificationCeiling: 'confidential',
      ops: ['read'], expiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(), authorization: auth,
    });
    expect(r).toEqual({ ok: true });
    const row = await getVaultKeyBindingRow(env.DB, OWNER, 'home-vault-test');
    expect(Date.parse(row!.expires_at)).toBe(signedUntil * 1000);
  });
});

describe.skipIf(!d1Available)('the owner withdraws the binding (audit P1-3)', () => {
  async function bound() {
    expect(await verifyAndStoreBinding(env, {
      owner: OWNER, vaultId: 'vault-1', kmsKeyRef: 'kek-1', allowedResources: ['vault:profile'], classificationCeiling: 'confidential',
      ops: ['read'], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), authorization: authorization(),
    })).toEqual({ ok: true });
  }
  const revoke = async (body: Record<string, unknown>) => {
    vi.resetModules();
    const app = (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> };
    return app.fetch(new Request('https://mcp.test/custody/vault-key/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env as never);
  };

  it('sets revoked_at on proof of control, and the binding stops resolving (audit P1-3)', async () => {
    await bound();
    const r = await revoke({ owner: OWNER, issuedAt: Math.floor(Date.now() / 1000), proof: '0xabcd', authorizationDigest: hashDelegation(authorization(), 28191, DM as never), nonce: crypto.randomUUID() });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, revoked: true });
    expect(await getVaultKeyBindingRow(env.DB, OWNER, 'home-vault-test')).toBeNull();
  });

  it('refuses without a valid owner proof and leaves the binding live', async () => {
    await bound();
    chain.signed = false;
    const named = { authorizationDigest: hashDelegation(authorization(), 28191, DM as never) };
    expect((await revoke({ owner: OWNER, issuedAt: Math.floor(Date.now() / 1000), proof: '0xabcd', ...named, nonce: crypto.randomUUID() })).status).toBe(401);
    expect((await revoke({ owner: OWNER, issuedAt: Math.floor(Date.now() / 1000) - 3600, proof: '0xabcd', ...named, nonce: crypto.randomUUID() })).status).toBe(401);
    expect(await getVaultKeyBindingRow(env.DB, OWNER, 'home-vault-test')).not.toBeNull();
  });
});
