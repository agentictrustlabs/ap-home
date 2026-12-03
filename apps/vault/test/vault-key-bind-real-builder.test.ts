// THE VAULT-KEY BIND AGAINST THE AUTHORIZATION THE HOME ACTUALLY BUILDS (audit P1-3; the sweep after the 2026-12-02 rollout
// defect, whose cause was a check tested only against hand-built input). The bind tests beside this one hand-build an
// authorization with no timestamp caveat and a zero authority; the Home's `buildVaultKeyAuthorization` signs a timestamp
// term (P1-3's own fix) under ROOT_AUTHORITY. Here the Home's builder and the Home's request body (`bindVaultKey`) reach
// `verifyAndStoreBinding` the way the route hands it over (wire salt → bigint). Faked: the chain (the validator says what
// the test says; the DelegationManager says not revoked) and D1.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyAndStoreBinding, type VaultKeyEnv } from '../src/vault-key';

process.env.NEXT_PUBLIC_CHAIN_ID ??= '34348'; // the Home's chain table is the committed faithchain one (its own suite says so too)
const H = await import('../../home/src/lib/delegation');
const { CHAIN_ID, CONTRACTS } = await import('../../home/src/lib/chain');

const OWNER = '0x6239a50bf724eae48e2d86af5df21ba294c27330' as const;
const SERVER_KEY = '0x0000000000000000000000000000000000000abc' as const;
const params = { vaultId: 'home-vault-test', kmsKeyRef: 'kek-1', serverKey: SERVER_KEY, allowedResources: ['vault:profile', 'vault:notes'], classificationCeiling: 'confidential', ops: ['read', 'write'] as ('read' | 'write')[] };

function world(chainSays: boolean) {
  const puts: unknown[] = [];
  const DB = { prepare: () => ({ bind: (...a: unknown[]) => ({ run: async () => { puts.push(a); return { success: true, meta: { changes: 1 } }; }, first: async () => null, all: async () => ({ results: [] }) }) }) };
  vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? '{}');
    const one = (r: { id: number; method: string; params?: Array<{ to?: string; data?: string }> }) => {
      // aims-w2 H4: the owner is a contract (code read first); ITS isValidSignature answers the magic value (or not).
      if (r.method === 'eth_getCode') return { jsonrpc: '2.0', id: r.id, result: '0x6001' };
      if (r.params?.[0]?.data?.startsWith('0x1626ba7e')) return { jsonrpc: '2.0', id: r.id, result: (chainSays ? '0x1626ba7e' : '0xffffffff') + '00'.repeat(28) };
      if (r.params?.[0]?.to?.toLowerCase() === CONTRACTS.delegationManager.toLowerCase()) return { jsonrpc: '2.0', id: r.id, result: '0x' + '0'.padStart(64, '0') };
      return { jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? `0x${CHAIN_ID.toString(16)}` : '0x' + (chainSays ? '1' : '0').padStart(64, '0') };
    };
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
  });
  const env = { DB, RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN_ID), DELEGATION_MANAGER: CONTRACTS.delegationManager, UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '22'.repeat(20), TIMESTAMP_ENFORCER: CONTRACTS.timestampEnforcer, VAULT_SERVER_ID: 'home-vault-test' } as unknown as VaultKeyEnv;
  return { env, puts };
}
/** What `bindVaultKey` posts, as the route hands it to `verifyAndStoreBinding`. */
function homeBody(over: Record<string, unknown> = {}) {
  const { delegation, expiresAt } = H.buildVaultKeyAuthorization(OWNER, params);
  delegation.signature = `0x${'ab'.repeat(65)}`;
  const wire = JSON.parse(JSON.stringify(H.toWire(delegation)));
  return { owner: OWNER, vaultId: params.vaultId, kmsKeyRef: params.kmsKeyRef, allowedResources: params.allowedResources, classificationCeiling: params.classificationCeiling, ops: params.ops, expiresAt, authorization: { ...wire, salt: BigInt(wire.salt) }, ...over } as never;
}

afterEach(() => vi.unstubAllGlobals());

describe("the vault binds the Home's own vault-key authorization (audit P1-3, real builder)", () => {
  it('stores the binding when the chain confirms the owner signed it', async () => {
    const w = world(true);
    expect(await verifyAndStoreBinding(w.env, homeBody())).toEqual({ ok: true });
    expect(w.puts).toHaveLength(1);
  });
  it('refuses the same authorization when the chain says the owner did not sign it, or when the body asks for more than was signed', async () => {
    const no = world(false);
    expect((await verifyAndStoreBinding(no.env, homeBody())).ok).toBe(false);
    for (const over of [{ allowedResources: [...params.allowedResources, 'vault:everything'] }, { kmsKeyRef: 'someone-elses-kek' }, { expiresAt: new Date(Date.now() + 3650 * 86_400_000).toISOString() }]) {
      const w = world(true);
      expect((await verifyAndStoreBinding(w.env, homeBody(over))).ok, JSON.stringify(Object.keys(over))).toBe(false);
      expect(w.puts).toHaveLength(0);
    }
  });
});
