// Pre-reset vault-key bindings (spec 448, second live defect after the P1-3 fix).
//
// After the generation-4 contract reset, every vault-key authorization an owner signed before it is EIP-712 over the
// RETIRED DelegationManager's domain, so it no longer verifies against the current one — and the P1-3 re-verification
// refused 427 of faithnet's 581 live bindings (the writings publisher among them). These tests use bindings shaped
// exactly as they sit in a live vault: written by the pre-0016 vault (no `authorization_digest`), naming the old
// placeholder delegate `0x…01`, root authority, one VAULT_KEY_USE caveat over `akcs:vault-kek:<owner>` with the
// default resources, a 65-byte custodian ECDSA signature over the previous generation's digest. The keys are test keys.
//
// The chain is simulated faithfully enough to decide the cases: `isValidSig(owner, hash, sig)` recovers the ECDSA
// signer (raw hash, then the eth-signed wrap, as AgentAccount._verifyEcdsa does) and asks whether it is one of the
// owner account's CURRENT custodians; `isRevoked(digest)` answers per DelegationManager.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, hashMessage, recoverAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { buildVaultKeyUseCaveat, buildCaveat, encodeTimestampTerms, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { universalSignatureValidatorAbi, isRevokedAbi } from '@agenticprimitives/chain-state-viem';
import { canonicalize, sha256Hex } from '@agenticprimitives/key-authorization';
import { buildVaultKeyVerifier, isVaultKeyBindingCurrent, resolvePersonVault, verifyAndStoreBinding, type VaultKeyEnv } from '../src/vault-key';
import { getVaultKeyBindingRow, legacyVaultKeyCounts } from '../src/db';
import { revokeChallengeHash } from '../src/principal-proof';
import { migratedD1, d1Available } from './support/d1.js';

const CHAIN = 34348;
const CURRENT_DM = '0x' + 'c0'.repeat(20);          // the estate's current DelegationManager
const PREVIOUS_DM = '0x' + 'b1'.repeat(20);         // the generation it replaced (declared by the estate)
const UNDECLARED_DM = '0x' + 'a2'.repeat(20);       // some other manager nobody declared
const USV = '0x' + '22'.repeat(20);
const TS = '0x' + '33'.repeat(20);
const SERVER_KEY = '0x' + '5e'.repeat(20);           // this vault's own key (VAULT_KEY_SERVER_DELEGATE)
const PLACEHOLDER_DELEGATE = '0x0000000000000000000000000000000000000001';
const SERVER_ID = 'demo-mcp';

// ── a faithful-enough chain ─────────────────────────────────────────────────────────────────────────────────────────
const custodians = new Map<string, Set<string>>();     // owner account → its CURRENT custodian EOAs
const revokedOn = new Map<string, Set<string>>();      // manager → revoked digests
let chainReads = 0;
function stubChain() {
  vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? '{}');
    const one = async (r: { id: number; method: string; params?: Array<{ to?: string; data?: Hex }> }) => {
      if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0x' + CHAIN.toString(16) };
      if (r.method === 'eth_getCode') return { jsonrpc: '2.0', id: r.id, result: '0x6001' }; // aims-w2 H4: every owner here is a contract account; its class is read first (not counted)
      chainReads++;
      const to = (r.params?.[0]?.to ?? '').toLowerCase();
      const data = r.params?.[0]?.data as Hex;
      let yes = false;
      if (data.startsWith('0x1626ba7e')) {
        // the owner account's OWN isValidSignature(hash, sig): accepts a current custodian's signature
        const { args } = decodeFunctionData({ abi: [{ type: 'function', name: 'isValidSignature', stateMutability: 'view', inputs: [{ type: 'bytes32' }, { type: 'bytes' }], outputs: [{ type: 'bytes4' }] }] as const, data }) as { args: [Hex, Hex] };
        const [hash, sig] = args;
        const set = custodians.get(to);
        if (set && (sig.length - 2) / 2 === 65) {
          for (const h of [hash, hashMessage({ raw: hash })]) {
            const who = (await recoverAddress({ hash: h, signature: sig }).catch(() => '')).toLowerCase();
            if (set.has(who)) { yes = true; break; }
          }
        }
        return { jsonrpc: '2.0', id: r.id, result: (yes ? '0x1626ba7e' : '0xffffffff') + '00'.repeat(28) };
      }
      if (to === USV) {
        const { args } = decodeFunctionData({ abi: universalSignatureValidatorAbi, data }) as { args: [Address, Hex, Hex] };
        const [signer, hash, sig] = args;
        const set = custodians.get(signer.toLowerCase());
        if (set && (sig.length - 2) / 2 === 65) {
          for (const h of [hash, hashMessage({ raw: hash })]) {
            const who = (await recoverAddress({ hash: h, signature: sig }).catch(() => '')).toLowerCase();
            if (set.has(who)) { yes = true; break; }
          }
        }
      } else {
        const { args } = decodeFunctionData({ abi: isRevokedAbi, data }) as { args: [Hex] };
        yes = revokedOn.get(to)?.has(args[0].toLowerCase()) ?? false;
      }
      return { jsonrpc: '2.0', id: r.id, result: '0x' + (yes ? '1' : '0').padStart(64, '0') };
    };
    const body = Array.isArray(req) ? await Promise.all(req.map(one)) : await one(req);
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
}

// ── a binding as it sits in the live vault ──────────────────────────────────────────────────────────────────────────
const custodian = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const OWNER = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address; // stands in for an account address

function liveShapedAuthorization(owner: Address = OWNER) {
  return {
    delegator: owner, delegate: PLACEHOLDER_DELEGATE as Address, authority: ROOT_AUTHORITY,
    caveats: [buildVaultKeyUseCaveat({
      vaultId: SERVER_ID, kmsKeyRef: `akcs:vault-kek:${owner}`, resources: ['person-pii', 'org-sensitive', 'profile', 'vault:*'],
      classificationCeiling: 'regulated.high', ops: ['read', 'write'], noSubdelegation: true,
    })],
    salt: 482917360519283746501928374650192837465n,
    signature: '0x' as Hex,
  };
}
async function signedUnder(manager: string, signer = custodian, owner: Address = OWNER) {
  const del = liveShapedAuthorization(owner);
  del.signature = await signer.sign({ hash: hashDelegation(del as never, CHAIN, manager as Address) });
  return del;
}
/** Write the row the way the pre-0016 vault wrote it: no authorization_digest, created before the reset. */
async function storeAsLive(sqlite: ReturnType<typeof migratedD1>['sqlite'], del: ReturnType<typeof liveShapedAuthorization>, opts: { expiresAt?: string } = {}) {
  const wire = { ...del, salt: del.salt.toString() };
  const hash = await sha256Hex(canonicalize(wire as never));
  sqlite.prepare(
    `INSERT INTO vault_key_bindings (owner_address, server_id, vault_id, kms_key_ref, allowed_resources, classification_ceiling, ops, expires_at, authorization_json, authorization_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-09-02 02:49:10', '2026-09-02 02:51:54')`,
  ).run(del.delegator.toLowerCase(), SERVER_ID, SERVER_ID, `akcs:vault-kek:${del.delegator.toLowerCase()}`, JSON.stringify(['person-pii', 'org-sensitive', 'profile', 'vault:*']),
    'regulated.high', JSON.stringify(['read', 'write']), opts.expiresAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString(), JSON.stringify(wire), hash);
}

let sqlite: ReturnType<typeof migratedD1>['sqlite'];
let env: VaultKeyEnv;
const ALLOW = { LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind', LEGACY_VAULT_KEY_DELEGATION_MANAGERS: PREVIOUS_DM };
beforeEach(() => {
  custodians.clear(); revokedOn.clear(); chainReads = 0;
  custodians.set(OWNER, new Set([custodian.address.toLowerCase()]));
  stubChain();
  const d = migratedD1();
  sqlite = d.sqlite;
  env = {
    DB: d.db, RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: CURRENT_DM, UNIVERSAL_SIGNATURE_VALIDATOR: USV,
    TIMESTAMP_ENFORCER: TS, VAULT_SERVER_ID: SERVER_ID, VAULT_KEY_SERVER_DELEGATE: SERVER_KEY,
    AKCS_BASE_URL: 'https://kms.example.test', AKCS_TENANT_ID: 't', AKCS_TOKEN: 'x', ...ALLOW,
  } as unknown as VaultKeyEnv;
});
afterEach(() => vi.unstubAllGlobals());

/** One vault operation for the owner, exactly as the routes do it: resolve the stored binding, verify it per op. */
async function use(owner: Address = OWNER, resource = 'vault:library.file'): Promise<boolean> {
  const pv = await resolvePersonVault(env, owner);
  if (!pv) return false;
  const v = await buildVaultKeyVerifier(env).verify({
    authorization: pv.authorization, binding: pv.binding,
    request: { vaultId: pv.binding.vaultId, ownerPersonSA: owner, serverId: SERVER_ID, resource, op: 'write', classification: 'internal' },
    now: new Date(),
  });
  return v.ok;
}
const uses = () => sqlite.prepare('SELECT owner_address, uses, legacy_manager FROM vault_key_legacy_uses').all() as Array<{ owner_address: string; uses: number; legacy_manager: string }>;

describe.skipIf(!d1Available)('a binding signed before the contract reset (spec 448, second live defect)', () => {
  it('is served when the estate allows legacy bindings and it verifies NOW under the declared previous manager — each use counted', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM));
    expect(await use()).toBe(true);
    expect(await use()).toBe(true); // the next use also verifies both managers
    expect(uses()).toEqual([{ owner_address: OWNER, uses: 2, legacy_manager: PREVIOUS_DM }]);
  });

  it('with the setting off, it is refused exactly as the strict vault refuses it', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM));
    const base = { ...env, LEGACY_VAULT_KEY_BINDINGS: undefined, LEGACY_VAULT_KEY_DELEGATION_MANAGERS: undefined };
    const variants = [
      {},                                                                                       // undeclared
      { LEGACY_VAULT_KEY_BINDINGS: 'refuse', LEGACY_VAULT_KEY_DELEGATION_MANAGERS: PREVIOUS_DM },
      { LEGACY_VAULT_KEY_BINDINGS: 'true', LEGACY_VAULT_KEY_DELEGATION_MANAGERS: PREVIOUS_DM },  // not the declared word
      { LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind' },                                      // no previous manager
      { LEGACY_VAULT_KEY_BINDINGS: 'allow-until-rebind', LEGACY_VAULT_KEY_DELEGATION_MANAGERS: CURRENT_DM },
    ];
    for (const v of variants) {
      env = { ...base, ...v } as VaultKeyEnv;
      expect(await use(), JSON.stringify(v)).toBe(false);
      expect(await isVaultKeyBindingCurrent(env, OWNER), JSON.stringify(v)).toMatchObject({ bound: false, stale: true });
    }
    expect(uses()).toEqual([]);
  });

  it('is refused once a recovery has retired the credential that signed it', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM));
    expect(await use()).toBe(true);
    custodians.set(OWNER, new Set([stranger.address.toLowerCase()])); // the recovery: a new custodian, the old one gone
    expect(await use()).toBe(false);
  });

  it('is refused when revoked on the current manager, or on the previous one', async () => {
    const del = await signedUnder(PREVIOUS_DM);
    await storeAsLive(sqlite, del);
    revokedOn.set(CURRENT_DM, new Set([hashDelegation(del as never, CHAIN, CURRENT_DM as Address).toLowerCase()]));
    expect(await use()).toBe(false);
    revokedOn.clear();
    revokedOn.set(PREVIOUS_DM, new Set([hashDelegation(del as never, CHAIN, PREVIOUS_DM as Address).toLowerCase()]));
    expect(await use()).toBe(false);
  });

  it('is refused once its stored term has run out', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM), { expiresAt: '2026-12-01T02:51:53.095Z' });
    expect(await use()).toBe(false);
  });

  it('is withdrawn by the vault\'s revoke route, and stays withdrawn', async () => {
    const del = await signedUnder(PREVIOUS_DM);
    await storeAsLive(sqlite, del);
    expect(await use()).toBe(true);
    const digest = hashDelegation(del as never, CHAIN, CURRENT_DM as Address); // the digest the route computes for a stored row
    const nonce = crypto.randomUUID();
    const issuedAt = Math.floor(Date.now() / 1000);
    const proof = await custodian.sign({ hash: revokeChallengeHash(OWNER, SERVER_ID, digest, nonce, issuedAt) });
    vi.resetModules();
    const app = (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> };
    const r = await app.fetch(new Request('https://mcp.test/custody/vault-key/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner: OWNER, issuedAt, proof, authorizationDigest: digest, nonce }) }), env as never);
    expect(r.status).toBe(200);
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER_ID)).toBeNull();
    expect(await use()).toBe(false);
  });

  it('a binding forged to LOOK legacy is refused: signed under a manager the estate never declared', async () => {
    await storeAsLive(sqlite, await signedUnder(UNDECLARED_DM));
    expect(await use()).toBe(false);
  });

  it('a binding forged to LOOK legacy is refused: signed under the declared previous manager by a key that never custodied the owner', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM, stranger));
    expect(await use()).toBe(false);
    expect(uses()).toEqual([]);
  });

  it('a legacy authorization can never be BOUND anew — legacy status belongs only to a binding already stored', async () => {
    const del = await signedUnder(PREVIOUS_DM);
    const r = await verifyAndStoreBinding(env, {
      owner: OWNER, vaultId: SERVER_ID, kmsKeyRef: `akcs:vault-kek:${OWNER}`, allowedResources: ['vault:*'], classificationCeiling: 'regulated.high',
      ops: ['read', 'write'], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), authorization: { ...del, delegate: SERVER_KEY as Address } as never,
    });
    expect(r.ok).toBe(false);
    expect(await getVaultKeyBindingRow(env.DB, OWNER, SERVER_ID)).toBeNull();
  });

  it('is-bound reports it stale (so the Home re-binds) without counting a use; the health counts it as awaiting re-bind', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM));
    expect(await isVaultKeyBindingCurrent(env, OWNER)).toMatchObject({ bound: false, stale: true, legacy: true });
    expect(uses()).toEqual([]);
    expect(await legacyVaultKeyCounts(env.DB, SERVER_ID, SERVER_KEY)).toEqual({ awaitingRebind: 1, awaitingRebindExpired: 0, servedOwners: 0, servedUses: 0 });
    await use();
    expect(await legacyVaultKeyCounts(env.DB, SERVER_ID, SERVER_KEY)).toEqual({ awaitingRebind: 1, awaitingRebindExpired: 0, servedOwners: 1, servedUses: 1 });
  });

  it('a fresh authorization through the bind path replaces the legacy row: legacy status ends, the KEK is the same', async () => {
    await storeAsLive(sqlite, await signedUnder(PREVIOUS_DM));
    expect(await use()).toBe(true);
    const fresh = {
      ...liveShapedAuthorization(), delegate: SERVER_KEY as Address, salt: 7n,
      caveats: [...liveShapedAuthorization().caveats, buildCaveat(TS as never, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 90 * 86_400))],
    };
    fresh.signature = await custodian.sign({ hash: hashDelegation(fresh as never, CHAIN, CURRENT_DM as Address) });
    const r = await verifyAndStoreBinding(env, {
      owner: OWNER, vaultId: SERVER_ID, kmsKeyRef: `akcs:vault-kek:${OWNER}`, allowedResources: ['person-pii', 'org-sensitive', 'profile', 'vault:*'],
      classificationCeiling: 'regulated.high', ops: ['read', 'write'], expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(), authorization: fresh as never,
    });
    expect(r).toEqual({ ok: true });
    const row = await getVaultKeyBindingRow(env.DB, OWNER, SERVER_ID);
    expect(JSON.parse(row!.authorization_json).delegate.toLowerCase()).toBe(SERVER_KEY);
    expect(row!.kms_key_ref).toBe(`akcs:vault-kek:${OWNER}`);
    const before = uses()[0]!.uses;
    expect(await use()).toBe(true);
    expect(uses()[0]!.uses).toBe(before); // served on the current generation now, not as legacy
    expect(await isVaultKeyBindingCurrent(env, OWNER)).toMatchObject({ bound: true, stale: false });
    expect(await legacyVaultKeyCounts(env.DB, SERVER_ID, SERVER_KEY)).toMatchObject({ awaitingRebind: 0, servedOwners: 0 });
  });

  it('a current-generation binding is unaffected by the setting and never counted as legacy', async () => {
    const del = { ...liveShapedAuthorization(), delegate: SERVER_KEY as Address };
    del.signature = await custodian.sign({ hash: hashDelegation(del as never, CHAIN, CURRENT_DM as Address) });
    await storeAsLive(sqlite, del);
    expect(await use()).toBe(true);
    expect(uses()).toEqual([]);
    custodians.set(OWNER, new Set()); // and it still dies with its credential
    expect(await use()).toBe(false);
  });

  it('reads the same encrypted record after recovery and a key version change only under a fresh grant', async () => {
    // Use the installed AKCS client and the real envelope adapter. Only the remote
    // key service and chain reads are fixtures. All key bytes are ephemeral.
    const rpc = globalThis.fetch;
    const ref = `akcs:vault-kek:${OWNER}`;
    const keyId = crypto.randomUUID();
    let activeVersion = 1;
    const retained = new Map<string, { key: string; version: number; aad: unknown }>();
    const opened: number[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('https://kms.example.test/')) return rpc(url, init);
      const input = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
      const protectionLevel = 'CVM_WRAPPED';
      if (url.endsWith('/generate')) {
        expect(input.purpose).toBe(ref.slice('akcs:'.length));
        const fresh = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
        const key = fresh(), wrappedDataKey = fresh();
        retained.set(wrappedDataKey, { key, version: activeVersion, aad: input.aadContext });
        return Response.json({ keyId, keyVersion: activeVersion, protectionLevel, plaintextDataKey: key, wrappedDataKey });
      }
      expect(url).toBe('https://kms.example.test/v1/data-keys/unwrap');
      const entry = retained.get(input.wrappedDataKey);
      expect(input.keyId).toBe(keyId);
      expect(input.keyVersion).toBe(entry?.version);
      expect(input.aadContext).toEqual(entry?.aad);
      opened.push(input.keyVersion);
      return Response.json({ plaintextDataKey: entry!.key, protectionLevel });
    });
    async function authorize(signer: typeof custodian, salt: bigint) {
      const terms = liveShapedAuthorization();
      const until = Math.floor(Date.now() / 1000) + 86400;
      const signed = { ...terms, delegate: SERVER_KEY as Address, salt,
        caveats: [...terms.caveats, buildCaveat(TS as Address, encodeTimestampTerms(0, until))] };
      signed.signature = await signer.sign({ hash: hashDelegation(signed as never, CHAIN, CURRENT_DM as Address) });
      return verifyAndStoreBinding(env, {
        owner: OWNER, vaultId: SERVER_ID, kmsKeyRef: ref, allowedResources: ['vault:*'],
        classificationCeiling: 'regulated.high', ops: ['read', 'write'],
        expiresAt: new Date(until * 1000).toISOString(), authorization: signed as never,
      });
    }
    const resource = 'vault:library.file';
    const authorizedVault = async (op: 'read' | 'write') => {
      const person = (await resolvePersonVault(env, OWNER))!;
      const verdict = await buildVaultKeyVerifier(env).verify({
        authorization: person.authorization, binding: person.binding,
        request: { vaultId: SERVER_ID, ownerPersonSA: OWNER, serverId: SERVER_ID, resource, op, classification: 'internal' },
        now: new Date(),
      });
      return verdict.ok ? person.vault : null;
    };
    expect(await authorize(custodian, 81n)).toEqual({ ok: true });
    const record = { example: crypto.randomUUID() };
    await (await authorizedVault('write'))!.writeGuarded(OWNER, resource, record, {});
    const snapshot = () => sqlite.prepare('SELECT * FROM vault_objects').all();
    const before = snapshot();
    expect(before).toHaveLength(1);
    expect(JSON.stringify(before)).not.toContain(record.example);
    activeVersion = 2;
    custodians.set(OWNER, new Set([stranger.address.toLowerCase()]));
    expect(await authorizedVault('read')).toBeNull();
    expect((await authorize(custodian, 82n)).ok).toBe(false);
    expect(opened).toEqual([]);
    expect(await authorize(stranger, 83n)).toEqual({ ok: true });
    expect((await (await authorizedVault('read'))!.readStored(OWNER, resource))?.data).toEqual(record);
    expect(opened).toEqual([1]); // Original key version, even with version 2 active.
    expect(snapshot()).toEqual(before);
    custodians.clear();
    expect(await authorizedVault('read')).toBeNull(); // Including with a warm DEK cache.
    expect(snapshot()).toEqual(before);
  });
});
