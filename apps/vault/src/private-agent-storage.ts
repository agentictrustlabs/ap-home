// Spec 470. Only the trusted private gate holds this binding. It verifies the
// enrollment proof and the owner's signatures before asking to create a record.
// No general resource name, key operation, replace, list, delete or HTTP route.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { composeFailHardSinks, createPiiGuardrailSink } from '@agenticprimitives/audit';
import { buildMethodAuthorityCaveats, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { AKCS_KEY_REF_PREFIX, akcsVaultKeyRef, provisionEnvelopeKey, selectVaultKeyProvider } from '@agenticprimitives/key-custody';
import { sealEnvelope, openEnvelope } from '@agenticprimitives/vault';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { addr, enrolled, signedGrant } from '@ap-home/shared/private-agent';
import { keccak256, type Hex } from 'viem';
import { agenticKmsConfig, isAgenticKms, type AkcsEnv } from './akcs.js';
import { withPosture } from './audit-posture.js';
import { createD1AuditSink, getVaultObjectRowAny, putVaultObjectRowGuarded, VaultRevConflictError } from './db.js';

type Env = AkcsEnv & {
  DB: D1Database; CHAIN_ID: string; ESTATE_ID?: string; DELEGATION_MANAGER: string;
  ALLOWED_METHODS_ENFORCER: string; ALLOWED_TARGETS_ENFORCER: string; TIMESTAMP_ENFORCER: string;
  DEMO_VAULT_PROVISION_ENABLED?: string; DEMO_VAULT_PROVISION_SKIP_PROOF?: string;
};
const classification = 'secret.high';
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const base64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

function scoped(env: Env, owner: Hex, id: Hex) {
  const chain = Number(env.CHAIN_ID);
  if (!Number.isSafeInteger(chain) || chain < 1 || String(chain) !== env.CHAIN_ID ||
      !addr.safeParse(owner).success || typeof id !== 'string' || !/^0x(?!0{64}$)[a-f0-9]{64}$/.test(id) ||
      !isAgenticKms(env) || !env.ESTATE_ID || env.AKCS_TENANT_ID !== env.ESTATE_ID ||
      !env.AKCS_TOKEN?.trim() || !env.AKCS_BASE_URL?.startsWith('https://') ||
      new URL(env.AKCS_BASE_URL).origin !== env.AKCS_BASE_URL || env.DEMO_VAULT_PROVISION_SKIP_PROOF === 'true')
    throw Error('private_vault_scope');
  const cfg = agenticKmsConfig(env);
  const protectionLevel = env.AKCS_KEY_PROTECTION_LEVEL ?? 'CVM_WRAPPED';
  if ((protectionLevel !== 'CVM_WRAPPED' && protectionLevel !== 'CVM_DERIVED') ||
      !cfg.acceptedProtectionLevels?.includes(protectionLevel) ||
      cfg.acceptedProtectionLevels.some(level => level !== 'CVM_WRAPPED' && level !== 'CVM_DERIVED'))
    throw Error('private_vault_protection');
  const kmsKeyRef = akcsVaultKeyRef(owner);
  const provision = { purpose: kmsKeyRef.slice(AKCS_KEY_REF_PREFIX.length),
    externalName: 'vault-kek-' + owner, protectionLevel } as const;
  const auditSink = withPosture(composeFailHardSinks(createPiiGuardrailSink(createD1AuditSink(env.DB), { mode: 'redact' })));
  const wrapper = selectVaultKeyProvider({ kmsKeyRef, agenticKms: cfg, auditSink });
  const scope = { owner: 'eip155:' + chain + ':' + owner, resource: 'private-agent:' + id, classification } as const;

  // Reconstruct the storage key from the exact approved record. A grant's ID is
  // the signed delegation digest, including its owner, target, window and actor.
  function validate(raw: unknown) {
    const enrollment = enrolled.safeParse(raw);
    if (enrollment.success) {
      const record = enrollment.data, plan = record.plan;
      if (plan.address !== owner || plan.chainId !== chain || plan.initializationDigest !== keccak256(plan.factoryCalldata) ||
          (record.method === 'email') !== !!record.custody || accountDigest(record) !== id)
        throw Error('private_vault_plan');
      return record;
    }
    const record = signedGrant.parse(raw);
    const enforcers = {
      allowedMethods: addr.parse(env.ALLOWED_METHODS_ENFORCER.toLowerCase()),
      allowedTargets: addr.parse(env.ALLOWED_TARGETS_ENFORCER.toLowerCase()),
      timestamp: addr.parse(env.TIMESTAMP_ENFORCER.toLowerCase()),
    };
    const method = 'agent.profile.displayName.read';
    if (record.delegate === owner || record.grant !== id || record.expires !== record.created + 900 ||
        hashDelegation({
          delegator: owner, delegate: record.delegate, authority: ROOT_AUTHORITY,
          salt: BigInt(record.salt), signature: '0x', caveats: buildMethodAuthorityCaveats({
            target: owner, method, enforcers, window: { validAfter: record.created, validUntil: record.expires - 1 },
          }),
        }, chain, addr.parse(env.DELEGATION_MANAGER.toLowerCase())) !== id) throw Error('private_vault_grant');
    return record;
  }

  async function read() {
    const row = await getVaultObjectRowAny(env.DB, scope.owner, scope.resource);
    if (!row) return null;
    if (row.owner_address !== scope.owner || row.resource !== scope.resource || row.deleted_at !== null ||
        row.rev !== 0 || row.classification !== classification) throw Error('private_vault_row');
    const crypto = JSON.parse(row.crypto_meta);
    if (crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || typeof crypto.dekKid !== 'string' ||
        !crypto.dekKid || !/^[1-9][0-9]*$/.test(crypto.keyVersion)) throw Error('private_vault_crypto');
    const data = await openEnvelope({ envelope: { ...scope, crypto }, wrapper,
      ciphertext: bytes(row.ciphertext_b64), wrappedDek: bytes(row.wrapped_dek_b64) });
    return validate(data);
  }

  async function put(input: object) {
    const data = validate(input);
    const existing = await read();
    if (existing) return accountDigest(existing) === accountDigest(data);
    if ('plan' in data) {
      if (env.DEMO_VAULT_PROVISION_ENABLED !== 'true') return false;
      await provisionEnvelopeKey(cfg, provision);
    }
    const sealed = await sealEnvelope({ ...scope, data, wrapper });
    if (!sealed.wrappedDek.length || !sealed.envelope.crypto.dekKid) return false;
    try {
      await putVaultObjectRowGuarded(env.DB, {
        owner_address: scope.owner, resource: scope.resource, classification,
        ciphertext_b64: base64(sealed.ciphertext), wrapped_dek_b64: base64(sealed.wrappedDek),
        crypto_meta: JSON.stringify(sealed.envelope.crypto),
      }, { expectRev: -1 });
    } catch (e) {
      if (!(e instanceof VaultRevConflictError)) throw e;
    }
    // An overlapping create must return the same authenticated contents.
    const saved = await read();
    return !!saved && accountDigest(saved) === accountDigest(data);
  }
  return { read, put };
}

export class HomePrivateAgentVault extends WorkerEntrypoint<Env> {
  async read(owner: Hex, id: Hex): Promise<object | null> {
    try { return await scoped(this.env, owner, id).read(); } catch { return null; }
  }
  async put(owner: Hex, id: Hex, data: object): Promise<boolean> {
    try { return await scoped(this.env, owner, id).put(data); } catch { return false; }
  }
}
