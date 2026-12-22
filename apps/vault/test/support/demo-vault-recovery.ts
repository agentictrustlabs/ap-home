// Companion to the isolated Nathan recovery exercise. The caller controls its own
// Anvil account and signing ceremonies. Only the wrapping service is simulated.
// The Worker, SQLite migrations, envelope encryption, service MAC, session token,
// scope enforcement and contract decisions all run here.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { vi } from 'vitest';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, hashDelegation,
  mintDelegationToken, ROOT_AUTHORITY, type Delegation,
} from '@agenticprimitives/delegation';
import { buildMacProvider } from '@agenticprimitives/key-custody';
import { bodyDigestHex, generateServiceMac } from '@agenticprimitives/mcp-runtime';
import { buildVaultKeyAuthorization, verifyAndStoreBinding } from '../../src/vault-key.js';
import { migratedD1 } from './d1.js';

type Sign = (digest: Hex) => Promise<Hex>;
type Options = {
  owner: Address; rpcUrl: string; delegationManager: Address; validator: Address; sign: Sign;
  enforcers: { timestampEnforcer: Address; valueEnforcer: Address; allowedTargetsEnforcer: Address; allowedMethodsEnforcer: Address };
};
const chainId = 31337;
const server = 'demo-mcp';
const kms = 'https://vault-recovery.invalid';
const recordType = 'member.profile';
const resource = 'vault:' + recordType;
const audience = 'urn:mcp:server:person';
const ephemeral = () => privateKeyToAccount(generatePrivateKey());

// Errors carry only the failed step. Never log grants, plaintext or credentials.
function check(ok: unknown, step: string): asserts ok {
  if (!ok) throw new Error('Isolated demo vault check failed at ' + step);
}

function wrappingService(purpose: string) {
  const keyId = crypto.randomUUID();
  const retained = new Map<string, { plain: string; aad: unknown; version: number }>();
  const opened: number[] = [];
  const protectionLevel = 'CVM_WRAPPED';
  let version = 1;
  return {
    opened,
    rotate() { version++; },
    async reply(path: string, raw: BodyInit | null | undefined) {
      const body = JSON.parse(new TextDecoder().decode(raw as Uint8Array));
      if (path === '/v1/data-keys/generate') {
        check(body.purpose === purpose, 'owner-bound key');
        const plain = randomBytes(32).toString('base64url');
        const wrappedDataKey = randomBytes(32).toString('base64url');
        retained.set(wrappedDataKey, { plain, aad: body.aadContext, version });
        return Response.json({ keyId, keyVersion: version, protectionLevel, plaintextDataKey: plain, wrappedDataKey });
      }
      const saved = retained.get(body.wrappedDataKey);
      check(path === '/v1/data-keys/unwrap' && saved && body.keyId === keyId &&
        body.keyVersion === saved.version && same(body.aadContext, saved.aad), 'retained key version and context');
      opened.push(saved.version);
      return Response.json({ plaintextDataKey: saved.plain, protectionLevel });
    },
    close() { retained.clear(); },
  };
}

export async function startDemoVaultRecovery({ owner, rpcUrl, delegationManager, validator, enforcers, sign }: Options) {
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(rpcUrl), 'loopback only');
  const chain = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
  check(await chain.getChainId() === chainId, 'local chain');
  const account = owner.toLowerCase() as Address;
  const purpose = 'vault-kek:' + account;
  const keys = wrappingService(purpose);
  const { db, sqlite } = migratedD1();
  const env = {
    DB: db, CHAIN_ID: String(chainId), RPC_URL: rpcUrl, DELEGATION_MANAGER: delegationManager,
    UNIVERSAL_SIGNATURE_VALIDATOR: validator, TIMESTAMP_ENFORCER: enforcers.timestampEnforcer,
    VALUE_ENFORCER: enforcers.valueEnforcer, ALLOWED_TARGETS_ENFORCER: enforcers.allowedTargetsEnforcer,
    ALLOWED_METHODS_ENFORCER: enforcers.allowedMethodsEnforcer, VAULT_SERVER_ID: server,
    VAULT_KEY_SERVER_DELEGATE: ephemeral().address, MCP_AUDIENCE: audience,
    AKCS_BASE_URL: kms, AKCS_TENANT_ID: 'fixture', AKCS_TOKEN: 'synthetic',
    A2A_MAC_SECRET: randomBytes(32).toString('hex'),
  };
  const prior = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin === kms) return keys.reply(url.pathname, init?.body);
    return prior(input, init);
  };
  const close = () => { globalThis.fetch = prior; keys.close(); sqlite.close(); };

  try {
    let warm = (await import('../../src/index.js')).default;
    const until = Math.floor(Date.now() / 1000) + 3_600;
    const window = buildCaveat(env.TIMESTAMP_ENFORCER, encodeTimestampTerms(0, until));
    const params = {
      owner: account, vaultId: server, kmsKeyRef: 'akcs:' + purpose,
      allowedResources: [resource], classificationCeiling: 'internal',
      ops: ['read', 'write'] as ('read' | 'write')[], expiresAt: new Date(until * 1000).toISOString(),
    };
    const delegate = ephemeral();
    const signed = async (d: Delegation, authorize: Sign) => ({
      ...d, signature: await authorize(hashDelegation(d, chainId, delegationManager)),
    });
    const issue = async (authorize: Sign, salt: bigint) => {
      const { authorization } = buildVaultKeyAuthorization(env, {
        ...params, serverKey: env.VAULT_KEY_SERVER_DELEGATE, salt,
      });
      const binding = { ...params, authorization: await signed({
        ...authorization, caveats: [...authorization.caveats, window],
      }, authorize) };
      check((await verifyAndStoreBinding(env, binding)).ok, 'bind current authority');
      const grant = await signed({
        delegator: account, delegate: delegate.address, authority: ROOT_AUTHORITY,
        caveats: [window, buildVaultRecordScopeCaveat([{ server, resources: [resource], ops: ['read', 'write'] }])],
        salt: salt + 1n, signature: '0x',
      }, authorize);
      return { binding, grant };
    };
    const tokenFor = async (delegation: Delegation) => (await mintDelegationToken({
      iss: 'demo', aud: audience, sub: account, sessionKeyAddress: delegate.address, delegation,
      ttlSeconds: 300, usageLimit: 32,
    }, (message) => delegate.signMessage({ message }))).token;
    const post = async (worker: typeof warm, token: string, args: { recordType: string; data?: unknown }) => {
      const route = 'data' in args ? 'set_vault_record' : 'get_vault_record';
      const body = JSON.stringify({ token, args });
      const correlation = crypto.randomUUID();
      const mac = await generateServiceMac({
        ctx: { audience, service: 'a2a-to-mcp', route, bodyDigest: bodyDigestHex(body) },
        provider: buildMacProvider(audience, { backend: 'local-aes', config: { sessionSecretHex: env.A2A_MAC_SECRET } }),
      });
      const result = await worker.fetch(new Request('https://vault.invalid/tools/' + route, {
        method: 'POST', body, headers: {
          'content-type': 'application/json', 'X-Correlation-Id': correlation, 'X-A2A-Mac': mac.mac, 'X-A2A-Mac-Nonce': mac.nonce,
          'X-A2A-Mac-Timestamp': mac.timestamp, 'X-A2A-Mac-Key-Id': mac.keyId,
        },
      }), env);
      return { correlation, status: result.status, body: await result.json() as { ok?: boolean; owner?: string; data?: unknown; error?: string } };
    };

    // Decisions survive the credential change. Require the exact old digest and
    // a reason for denial, so a broken RPC, expired token or outage cannot pass.
    const accepted = (grant: Delegation) => sqlite.prepare(
      "SELECT id, digest, context_json FROM audit_events WHERE action='delegation.verify.accept' AND digest=? ORDER BY rowid",
    ).all(hashDelegation(grant, chainId, delegationManager));
    const profile = { displayName: 'Nathan', marker: crypto.randomUUID() };
    const scope = () => sqlite.prepare(`SELECT owner_address, server_id, vault_id, kms_key_ref, allowed_resources,
      classification_ceiling, ops, expires_at FROM vault_key_bindings`).all();
    const objects = () => sqlite.prepare('SELECT * FROM vault_objects').all();
    const permitted = async (worker: typeof warm, token: string) => {
      const { status, body } = await post(worker, token, { recordType });
      check(status === 200 && body.ok && body.owner?.toLowerCase() === account && same(body.data, profile), 'original content');
      check((await post(worker, token, { recordType: 'library.file' })).body.error === 'record_scope_denied', 'other record');
      check((await post(worker, token, { recordType, data: null })).body.error === 'record_scope_denied', 'no delete');
    };
    const original = await issue(sign, 1n);
    const first = await tokenFor(original.grant);
    check((await post(warm, first, { recordType, data: profile })).body.ok, 'initial write');
    const before = objects();
    const permissions = scope();
    check(before.length === 1 && !JSON.stringify(before).includes(profile.marker) && permissions.length === 1, 'sealed object');
    await permitted(warm, first);
    check(same(keys.opened, [1]), 'initial unwrap');
    let history = accepted(original.grant);
    check(history.length > 0, 'initial grant evidence');
    const denied = async (worker: typeof warm, token: string, grant: Delegation, step: string) => {
      const { status, body, correlation } = await post(worker, token, { recordType });
      check(status === 401 && body.error === 'auth failed' && !('data' in body), step);
      const refusal = sqlite.prepare(`SELECT reason FROM audit_events WHERE correlation_id=? AND digest=?
        AND action='delegation.verify.reject'`).get(correlation, hashDelegation(grant, chainId, delegationManager));
      check(refusal?.reason === 'signature validation failed' || refusal?.reason === 'delegation revoked', step + ' audit');
    };
    let replacement: Awaited<ReturnType<typeof issue>> | undefined;
    let current: string | undefined;
    return {
      async confirmContinuity() {
        // Losing a browser changes no permission or ciphertext. The original
        // grant is valid until its signing credential is actually retired.
        vi.resetModules();
        warm = (await import('../../src/index.js')).default;
        await permitted(warm, first);
        check(same(objects(), before) && same(scope(), permissions), 'unchanged before retirement');
        history = accepted(original.grant);
        check(same(keys.opened, [1, 1]), 'original grant before retirement');
      },
      async recover(replacementSign: Sign) {
        keys.rotate();
        check(!(await verifyAndStoreBinding(env, original.binding)).ok, 'retired binding replay');
        await denied(warm, first, original.grant, 'retired warm grant');
        replacement = await issue(replacementSign, 3n);
        check(same(scope(), permissions) && same(replacement.grant.caveats, original.grant.caveats), 'reviewed scope and expiry');
        await denied(warm, first, original.grant, 'retired grant after rebind');
        check(!(await verifyAndStoreBinding(env, original.binding)).ok, 'old binding cannot replace new');
        vi.resetModules();
        const cold = (await import('../../src/index.js')).default;
        await denied(cold, await tokenFor(original.grant), original.grant, 'fresh presentation of retired grant');
        check(same(keys.opened, [1, 1]), 'no unauthorized unwrap');
        current = await tokenFor(replacement.grant);
        await permitted(cold, current);
        check(same(keys.opened, [1, 1, 1]), 'retained version after recovery');
        check(same(objects(), before), 'unchanged encrypted object');
        check(same(accepted(original.grant), history) && accepted(replacement.grant).length > 0, 'retained decision evidence');
      },
      async confirmRetired() {
        check(replacement && current, 'recovery order');
        check(!(await verifyAndStoreBinding(env, replacement.binding)).ok, 'replacement binding replay');
        await denied((await import('../../src/index.js')).default, current, replacement.grant, 'replacement retirement');
        await denied(warm, await tokenFor(replacement.grant), replacement.grant, 'new session on retired replacement');
        check(same(objects(), before) && same(keys.opened, [1, 1, 1]), 'retirement preserved data');
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
