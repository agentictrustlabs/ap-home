// demo-mcp per-person vault key resolution + authorization (spec 278 P4).
//
// Composes the spec-278 primitives end-to-end with NO global key for person data
// (VKB-D1) and NO fallbacks: every vault operation resolves the owner's
// VaultKeyBinding; absent one, the caller fails closed. The binding selects a
// per-person GCP KEK (key-custody.selectVaultKeyProvider) and carries the
// person-SA-signed VaultKeyAuthorization, which the KAS verifier
// (key-authorization.createVaultKeyAuthorizationVerifier) checks per op — its
// VAULT_KEY_USE caveat (delegation) decoded + matched to the binding, and its
// signature verified via ERC-1271 against the person SA (UniversalSignatureValidator).
//
// Bindings are created by the connected-custodian ceremony (P5). Until one exists
// for an owner, this module returns null and the handlers return vault_key_unauthorized.

import { noteObservation } from './audit-posture';
import { createPublicClient, http, keccak256, stringToHex, type Address } from 'viem';
import type { Vault } from '@agenticprimitives/vault';
import {
  createVaultKeyAuthorizationVerifier,
  type VaultKeyBindingV1,
  type VaultKeyAuthorizationVerifier,
} from '@agenticprimitives/key-authorization';
import {
  hashDelegation,
  decodeVaultKeyUseTerms,
  decodeTimestampTerms,
  buildVaultKeyUseCaveat,
  VAULT_KEY_USE_ENFORCER,
  ROOT_AUTHORITY,
  type Delegation,
  type Hex,
} from '@agenticprimitives/delegation';
import { selectVaultKeyProvider, akcsVaultKeyRef, AKCS_KEY_REF_PREFIX } from '@agenticprimitives/key-custody';
import { agenticKmsConfig, isAgenticKms, type AkcsEnv } from './akcs.js';
import { cachingDekWrapper, FreshKeys } from './dek-cache';
import { canonicalize, sha256Hex, type Sha256 } from '@agenticprimitives/key-authorization';
import { createDemoVault, type DemoVault } from './vault.js';
import { getVaultKeyBindingRow, getAnyVaultKeyBindingRow, putVaultKeyBindingRow, isVaultKeyAuthorizationRevoked, hasSigVerdict, putSigVerdict, noteLegacyVaultKeyUse, type VaultKeyBindingRow } from './db.js';
// The UniversalSignatureValidator ABI lives in `chain-state-viem` — ONE declaration, so a
// signature check here cannot drift from the one the authority reader makes.
import { isRevokedAbi as DM_IS_REVOKED_ABI } from '@agenticprimitives/chain-state-viem';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';

/** The host id a person SA authorizes in its VaultKeyBinding — the `server` every record-scope grant names and
 *  the key of every binding row. A DEPLOYMENT's name for its vault (`VAULT_SERVER_ID` in wrangler vars): a second
 *  deployment on the same chain (spec 399 — a product repo's own estate) names its own, so a grant made to one
 *  vault never satisfies another. Unset ⇒ `demo-mcp`, the id Ring 0's estates were provisioned under; Ring-0
 *  developers see no change (spec 399 §0.1). */
export const DEFAULT_VAULT_SERVER_ID = 'demo-mcp';
export function vaultServerId(env: { VAULT_SERVER_ID?: string }): string {
  return (env.VAULT_SERVER_ID ?? '').trim() || DEFAULT_VAULT_SERVER_ID;
}

export interface VaultKeyEnv extends AkcsEnv {
  DB: D1Database;
  /** This deployment's vault server id (see `vaultServerId`). */
  VAULT_SERVER_ID?: string;
  RPC_URL: string;
  CHAIN_ID: string;
  DELEGATION_MANAGER: string;
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
  GCP_SERVICE_ACCOUNT_JSON?: string;
  /** DEV ONLY — see {@link localKekEnabled}. */
  DEMO_VAULT_LOCAL_KEK_SECRET?: string;
  /** This vault's own key address (the delegate a VaultKeyAuthorization must name). Set on generation 4. */
  VAULT_KEY_SERVER_DELEGATE?: string;
  /** The TimestampEnforcer — a signed validity window on the authorization bounds the binding's expiry. */
  TIMESTAMP_ENFORCER?: string;
  /** `allow-until-rebind` serves a stored binding signed under a previous contract generation (see
   *  {@link legacyVaultKeyPolicy}); anything else, or unset, refuses it. Declared by the estate, never on production. */
  LEGACY_VAULT_KEY_BINDINGS?: string;
  /** The previous generations' DelegationManager addresses on this vault's CHAIN_ID, comma-separated. */
  LEGACY_VAULT_KEY_DELEGATION_MANAGERS?: string;
}

export const LEGACY_VAULT_KEY_ALLOW = 'allow-until-rebind';

/**
 * PRE-RESET BINDINGS (spec 448, second live defect). A vault-key authorization is EIP-712 over its DelegationManager's
 * domain, so after a contract reset every authorization the owners signed before it fails the current manager's check
 * although nothing about the owner's permission changed. Where the estate declares it, such a binding is served while —
 * asked on chain, now — its signature verifies for the owner's account under a DECLARED previous manager on this chain
 * and that manager has not revoked it. Everything else stays refused: a revocation on the current manager, a signature
 * the owner's account no longer accepts (a recovery retired the credential), a revocation here, an expiry. Only the
 * stored, bound authorization qualifies (never one presented at bind time), so no new legacy binding can be made.
 */
export function legacyVaultKeyPolicy(env: Pick<VaultKeyEnv, 'LEGACY_VAULT_KEY_BINDINGS' | 'LEGACY_VAULT_KEY_DELEGATION_MANAGERS' | 'DELEGATION_MANAGER'>):
  { allow: false } | { allow: true; managers: Address[] } {
  if ((env.LEGACY_VAULT_KEY_BINDINGS ?? '').trim() !== LEGACY_VAULT_KEY_ALLOW) return { allow: false };
  const current = (env.DELEGATION_MANAGER ?? '').trim().toLowerCase();
  const managers = (env.LEGACY_VAULT_KEY_DELEGATION_MANAGERS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^0x[0-9a-f]{40}$/.test(s) && !/^0x0{40}$/.test(s) && s !== current);
  if (!managers.length) return { allow: false }; // allowed but no previous manager declared: nothing can qualify
  return { allow: true, managers: [...new Set(managers)] as Address[] };
}

// ─── DEV-ONLY local per-person KEKs ─────────────────────────────────────────────────────────────
// Production wields per-person KEKs in GCP Cloud KMS (spec 278 VKB-D1). A local stack (anvil / a
// private chain, `wrangler dev`) has no KMS, so the vault ceremony used to stop at `provision` (501)
// and every vault read/write stayed `vault_key_unauthorized`. With DEMO_VAULT_LOCAL_KEK_SECRET set —
// and ONLY outside production, where it is refused like DEMO_VAULT_PROVISION_SKIP_PROOF — a binding
// may reference `local-kek:<owner>`: a per-person key DERIVED from the dev secret + owner, wielded via
// key-custody's LocalAesProvider (HKDF envelope, its own production guard). Still no global key on the
// data path (each owner's derived master differs), and the owner-control proof + VaultKeyAuthorization
// verification are unchanged; only WHERE the KEK lives differs.
export const LOCAL_KEK_PREFIX = 'local-kek:';

export function localKekRef(owner: string): string {
  return `${LOCAL_KEK_PREFIX}${owner.toLowerCase()}`;
}

export function isLocalKekRef(kmsKeyRef: string | undefined | null): boolean {
  return !!kmsKeyRef && kmsKeyRef.startsWith(LOCAL_KEK_PREFIX);
}

function isProductionRuntime(): boolean {
  try {
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  } catch {
    return false;
  }
}

/** True iff the dev secret is set AND this is not a production runtime (fail-closed in prod). */
export function localKekEnabled(env: Pick<VaultKeyEnv, 'DEMO_VAULT_LOCAL_KEK_SECRET'>): boolean {
  const secret = (env.DEMO_VAULT_LOCAL_KEK_SECRET ?? '').trim();
  if (!/^(0x)?[0-9a-fA-F]{32,}$/.test(secret)) return false;
  if (isProductionRuntime()) {
    console.warn('[demo-mcp] DEMO_VAULT_LOCAL_KEK_SECRET is set in production — REFUSED (per-person KEKs must live in KMS).');
    return false;
  }
  return true;
}

/** The owner's derived local master (hex, no 0x): keccak256(secret ‖ owner). */
function localKekMasterHex(secret: string, owner: string): string {
  return keccak256(stringToHex(`${secret.trim().toLowerCase()}\n${owner.toLowerCase()}`)).slice(2);
}

// UniversalSignatureValidator.isValidSig(signer, hash, sig) — ERC-1271/6492/ECDSA
// across any connection strategy (same surface DEL-001 uses).

function bindingFromRow(row: VaultKeyBindingRow): VaultKeyBindingV1 {
  return {
    type: 'VaultKeyBindingV1',
    vaultId: row.vault_id,
    ownerPersonSA: row.owner_address,
    kmsKeyRef: row.kms_key_ref,
    allowedServerId: row.server_id,
    allowedResources: JSON.parse(row.allowed_resources) as string[],
    classificationCeiling: row.classification_ceiling,
    ops: JSON.parse(row.ops) as ('read' | 'write')[],
    expiresAt: row.expires_at,
    rotationPolicy: { mode: 'manual', retainPriorKeys: true },
    noSubdelegation: true,
    authorizationRef: `urn:ap:vault-key-auth:${row.owner_address}`,
    authorizationHash: row.authorization_hash as `sha256:${string}`,
  };
}

export interface PersonVault {
  binding: VaultKeyBindingV1;
  authorization: Delegation;
  vault: DemoVault;
}

// Delegation `salt` is a bigint, which JSON can't represent — it travels + persists as a
// string (wire form). These two keep the conversion in ONE place: store/hash the wire form;
// coerce salt → bigint whenever a Delegation is reconstructed for `hashDelegation`.
function delegationToWire(d: Delegation): Record<string, unknown> {
  return { ...d, salt: d.salt.toString() };
}
function delegationFromWire(json: string): Delegation {
  const w = JSON.parse(json) as Record<string, unknown>;
  return { ...(w as object), salt: BigInt(w.salt as string) } as Delegation;
}

/** The key service this binding names. Fails closed when its settings are missing; it never names another. */
function keyProviderOf(env: VaultKeyEnv, row: NonNullable<Awaited<ReturnType<typeof getVaultKeyBindingRow>>>) {
  let provider;
  if (isLocalKekRef(row.kms_key_ref)) {
    if (!localKekEnabled(env)) {
      throw new Error(
        'resolvePersonVault: this binding references a dev-only local KEK (local-kek:) but ' +
          'DEMO_VAULT_LOCAL_KEK_SECRET is unset or this is production. Re-bind against a KMS KEK.',
      );
    }
    provider = selectVaultKeyProvider({
      allowFixtureKey: true, // dev-only local envelope — LocalAesProvider keeps its own production guard
      fixtureKeyHex: localKekMasterHex(env.DEMO_VAULT_LOCAL_KEK_SECRET!, row.owner_address),
    });
  } else if (row.kms_key_ref.startsWith(AKCS_KEY_REF_PREFIX)) {
    // AKCS per-person KEK. The ref carries the ENVELOPE key's PURPOSE, because AKCS resolves
    // `data-keys/generate` by purpose rather than by key id; a per-person purpose therefore selects
    // that person's own key, which is what VKB-D1 requires (AAD binding on one tenant key would not be).
    // key-custody fails closed if the AKCS config is absent — it never degrades to GCP or local-aes.
    provider = selectVaultKeyProvider({
      kmsKeyRef: row.kms_key_ref,
      agenticKms: agenticKmsConfig(env),
    });
  } else {
    if (!env.GCP_SERVICE_ACCOUNT_JSON) {
      throw new Error(
        'resolvePersonVault: GCP_SERVICE_ACCOUNT_JSON is required to wield a per-person GCP KEK (spec 278). ' +
          'No local-aes fallback for person data.',
      );
    }
    provider = selectVaultKeyProvider({
      kmsKeyRef: row.kms_key_ref,
      serviceAccountJson: env.GCP_SERVICE_ACCOUNT_JSON,
    });
  }
  return provider;
}

/**
 * Resolve the per-person vault for an owner: the binding + its per-person-KEK-backed
 * `Vault` + the presented authorization. Returns `null` when no binding exists — the
 * caller MUST fail closed (VKB-D1; there is no global-key fallback). Throws if a binding
 * exists but GCP creds are missing (a misconfiguration, not a person-authorization gap).
 */
export async function resolvePersonVault(
  env: VaultKeyEnv, owner: string, opts: { freshKeyFor?: { resource: string; classification: string }; keys?: FreshKeys } = {},
): Promise<PersonVault | null> {
  const row = await getVaultKeyBindingRow(env.DB, owner, vaultServerId(env));
  if (!row) return null;
  // VL-W3 — memoize the KMS DEK-unwrap in-isolate (cachingDekWrapper). Sits downstream of this
  // function's callers' per-op vault-key auth gate, so it never bypasses authorization; it only spares
  // repeat reads the cross-cloud KMS `:decrypt` (the dominant read latency).
  const caching = cachingDekWrapper(keyProviderOf(env, row), opts.keys?.unwraps);
  // A write's fresh data key can be asked for before the write is allowed (dek-cache.ts `FreshKeys`). A key made under
  // another binding is not used: the binding is read again for the write.
  const keys = opts.keys ?? (opts.freshKeyFor ? new FreshKeys() : undefined);
  if (opts.freshKeyFor) keys!.prepare(caching, row.kms_key_ref, { owner, ...opts.freshKeyFor });
  return {
    binding: bindingFromRow(row),
    authorization: delegationFromWire(row.authorization_json), // salt → bigint for hashDelegation
    vault: createDemoVault(env.DB, keys ? keys.over(caching, row.kms_key_ref) : caching),
  };
}

/**
 * Lightweight "does this owner already have a LIVE vault-key binding?" check — used by onboarding
 * to skip the activation step for members who are already bound (so returning members aren't
 * re-prompted). A revoked binding is excluded by the query; an expired one is treated as unbound.
 */
export async function isVaultKeyBound(env: Pick<VaultKeyEnv, 'DB' | 'VAULT_SERVER_ID'>, owner: string): Promise<boolean> {
  const row = await getVaultKeyBindingRow(env.DB, owner, vaultServerId(env));
  if (!row) return false;
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return false;
  return true;
}

/**
 * Spec 311 (server complement to the client deployment-epoch guard) — is the owner's binding
 * not just PRESENT but CURRENT? A binding's stored authorization binds the DelegationManager as its
 * EIP-712 `verifyingContract`. After a full-reset redeploy (new DM) that authorization exists in D1
 * but no longer ERC-1271-verifies against the current DM, so `isVaultKeyBound` (existence-only) returns
 * true, the client's idempotent activation SKIPS re-binding, and every vault read then fails
 * `vault_key_unauthorized` forever. This re-runs the SAME signature verify the read path uses, over an
 * in-scope probe request, so a stale binding surfaces as `bound: false` (+ `stale: true`) and onboarding
 * re-binds against the live contracts.
 *
 * Fail-open ONLY on infra uncertainty: a DEFINITIVE `false` verdict (e.g. digest mismatch vs the new DM)
 * ⇒ stale ⇒ re-bind; an RPC/verifier ERROR can't determine currency and is treated as bound (the per-read
 * `authorizePersonVaultOp` fail-closes on the same check if truly stale) — no re-bind storm on a blip.
 */
export async function isVaultKeyBindingCurrent(
  env: VaultKeyEnv,
  owner: string,
): Promise<{ bound: boolean; stale: boolean; legacy?: true; allowedResources: string[] }> {
  const row = await getVaultKeyBindingRow(env.DB, owner, vaultServerId(env));
  if (!row) return { bound: false, stale: false, allowedResources: [] };
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
    return { bound: false, stale: false, allowedResources: [] };
  }
  const binding = bindingFromRow(row);
  const authorization = delegationFromWire(row.authorization_json);
  const allowedResources = binding.allowedResources ?? [];
  // A binding served as LEGACY (signed under a previous contract generation) is reported as STALE, exactly as before
  // legacy bindings were served: the Home's activation re-binds a stale binding, and the fresh authorization replaces
  // the legacy row. Reads keep working in the meantime. A status probe is not a use, so it is not counted.
  let legacy = false;
  try {
    const verdict = await buildVaultKeyVerifier(env, { countLegacyUse: false, onLegacy: () => { legacy = true; } }).verify({
      authorization,
      binding,
      request: {
        vaultId: binding.vaultId,
        ownerPersonSA: owner,
        serverId: vaultServerId(env),
        resource: allowedResources[0] ?? 'vault:*',
        op: binding.ops?.[0] ?? 'read',
        classification: binding.classificationCeiling,
      },
      now: new Date(),
    });
    if (!verdict.ok) {
      console.warn(
        `[vault-key] is-bound: STALE binding owner=${owner} reason=${verdict.reason} — authorization no longer ` +
          `verifies against the current DelegationManager (likely a full-reset redeploy); re-bind required.`,
      );
      return { bound: false, stale: true, allowedResources };
    }
    if (legacy) {
      console.warn(`[vault-key] is-bound: LEGACY binding owner=${owner.toLowerCase()} — served until re-bound; reported stale so the Home re-binds.`);
      return { bound: false, stale: true, legacy: true, allowedResources };
    }
    return { bound: true, stale: false, allowedResources };
  } catch (e) {
    // Infra/RPC/verifier error — cannot determine currency. Treat as bound: the per-read authorize path
    // (authorizePersonVaultOp) runs the same verify and fail-closes if the binding is truly stale, so we
    // don't force a spurious re-bind (which re-provisions a KEK) on a transient RPC blip.
    console.warn('[vault-key] is-bound currency check errored (treating as bound):', e instanceof Error ? e.message : String(e));
    return { bound: true, stale: false, allowedResources };
  }
}

/** The authorized resource scope of an owner's LIVE binding ([] if none/expired). Lets onboarding detect a
 *  STALE binding (one created before the `vault:*` namespace default) and re-bind to upgrade it — otherwise
 *  the member's app records (`vault:<app>:<type>`) stay `resource_not_authorized` forever. */
export async function getVaultKeyAllowedResources(env: Pick<VaultKeyEnv, 'DB' | 'VAULT_SERVER_ID'>, owner: string): Promise<string[]> {
  const row = await getVaultKeyBindingRow(env.DB, owner, vaultServerId(env));
  if (!row) return [];
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return [];
  try { return JSON.parse(row.allowed_resources) as string[]; } catch { return []; }
}

/**
 * The real vault-key authorization verifier (spec 278 §5). The scope engine
 * (key-authorization) handles owner/server/vault/resource/op/ceiling/expiry; this
 * injected check (1) requires a `VAULT_KEY_USE` caveat whose `kmsKeyRef` matches the
 * binding, (2) requires the delegator to be the binding's owner SA, and (3) verifies
 * the person SA actually SIGNED the authorization via ERC-1271 (UniversalSignatureValidator).
 * No stub: a forged/unsigned authorization fails the on-chain signature check.
 */
/** `trustPin: false` is BIND TIME: the pin is being computed from the very authorization presented, so it proves
 *  nothing yet and the on-chain signature check must run (see verifyAndStoreBinding).
 *  `onLegacy` is told when the bound authorization was served as a pre-reset binding; `countLegacyUse: false` is for a
 *  status probe, which is not a use. */
export function buildVaultKeyVerifier(
  env: VaultKeyEnv,
  opts: { trustPin?: boolean; onLegacy?: (manager: Address) => void; countLegacyUse?: boolean } = {},
): VaultKeyAuthorizationVerifier {
  const trustPin = opts.trustPin !== false;
  const countLegacyUse = opts.countLegacyUse !== false;
  return createVaultKeyAuthorizationVerifier({
    verifyAuthorization: async ({ authorization, binding }) => {
      const del = authorization as Delegation;
      if (!del?.caveats || !del.signature || !del.delegator) return false;

      const caveat = del.caveats.find((c) => c.enforcer.toLowerCase() === VAULT_KEY_USE_ENFORCER.toLowerCase());
      if (!caveat) return false;
      let grant;
      try {
        grant = decodeVaultKeyUseTerms(caveat.terms);
      } catch {
        return false;
      }
      if (grant.kmsKeyRef !== binding.kmsKeyRef) return false;
      if (grant.noSubdelegation !== true) return false;
      if (del.delegator.toLowerCase() !== binding.ownerPersonSA.toLowerCase()) return false;

      // THE CHAIN DECIDES, ON A BOUNDED TERM (audit P1-3). The authorization is the person's standing permission for
      // this host to unwrap her records, so it lasts exactly as long as the chain says it does: its signature must
      // still verify (a recovery retires the credential that made it — recovery re-approves nothing) and its hash must
      // not be revoked on the DelegationManager. A positive answer for the BOUND authorization (presented hash == the
      // binding's pin) is remembered in D1 for SIG_VERDICT_TTL_SECONDS — the same term a delegation-signature verdict
      // has — and then asked again. A miss, a different authorization, or bind time (`trustPin: false`) asks the chain.
      const presentedHash = (await sha256Hex(canonicalize(delegationToWire(del)))) as Sha256;
      const bound = trustPin && presentedHash === binding.authorizationHash;
      const verdictKey = `vault-key-authorization:${presentedHash}`;
      const legacyVerdictKey = (manager: Address) => `vault-key-authorization-legacy:${manager.toLowerCase()}:${presentedHash}`;
      const legacy = bound ? legacyVaultKeyPolicy(env) : ({ allow: false } as const);
      const servedAsLegacy = async (manager: Address) => {
        opts.onLegacy?.(manager);
        if (!countLegacyUse) return;
        console.log(`[vault-key] LEGACY binding served owner=${binding.ownerPersonSA.toLowerCase()} manager=${manager.toLowerCase()} — awaiting re-bind`);
        await noteLegacyVaultKeyUse(env.DB, binding.ownerPersonSA, binding.allowedServerId, manager).catch((e) =>
          console.warn('[vault-key] legacy use not counted:', e instanceof Error ? e.message : String(e)));
      };
      // AIMS M16 — what this answer rested on goes into the request's audit posture: a verdict served from D1 (B3) or a
      // live read (which carries no block here). Recorded, never re-read.
      const vkNote = (source: string, answer: boolean | null) => noteObservation({ kind: 'vault-key-authorization', chainId: Number(env.CHAIN_ID), source, answer });
      if (bound && (await hasSigVerdict(env.DB, verdictKey))) { vkNote('d1-verdict', true); return true; }
      if (legacy.allow) {
        for (const manager of legacy.managers) {
          if (await hasSigVerdict(env.DB, legacyVerdictKey(manager))) { vkNote('d1-verdict-legacy', true); await servedAsLegacy(manager); return true; }
        }
      }

      const usv = env.UNIVERSAL_SIGNATURE_VALIDATOR?.trim();
      if (!usv) {
        throw new Error('buildVaultKeyVerifier: UNIVERSAL_SIGNATURE_VALIDATOR is required to verify the vault-key authorization signature (fail-closed).');
      }
      const client = createPublicClient({ transport: http(env.RPC_URL) });
      const ask = (manager: Address) => {
        const digest = hashDelegation(del, Number(env.CHAIN_ID), manager);
        return Promise.all([
          verifySignatureClassified(client, { signer: del.delegator, digest, signature: del.signature }, { usv }),
          client.readContract({
            address: manager,
            abi: DM_IS_REVOKED_ABI,
            functionName: 'isRevoked',
            args: [digest],
          }) as Promise<boolean>,
        ]).then(([ok, revoked]) => ({ digest, ok, revoked }));
      };
      const current = await ask(env.DELEGATION_MANAGER as Address);
      vkNote('chain-direct', current.ok === true && current.revoked === false);
      if (current.ok === true && current.revoked === false) {
        if (bound) await putSigVerdict(env.DB, verdictKey, Number(env.CHAIN_ID)).catch(() => {});
        return true;
      }
      // Revoked on the current manager: withdrawn, whatever else is true.
      if (current.revoked !== false || !legacy.allow) return false;
      if (await isVaultKeyAuthorizationRevoked(env.DB, current.digest.toLowerCase())) return false;
      // Signed under a previous generation? Only if the owner's account accepts the signature NOW over that
      // generation's digest, and that manager has not revoked it, and it was not withdrawn here.
      for (const manager of legacy.managers) {
        const prior = await ask(manager);
        if (prior.ok !== true) continue;
        if (prior.revoked !== false) return false;
        if (await isVaultKeyAuthorizationRevoked(env.DB, prior.digest.toLowerCase())) return false;
        await putSigVerdict(env.DB, legacyVerdictKey(manager), Number(env.CHAIN_ID)).catch(() => {});
        await servedAsLegacy(manager);
        return true;
      }
      return false;
    },
  });
}

// ─── spec 278 P5 — connected-custodian ceremony (host side) ───────────────

export interface VaultKeyBindingParams {
  owner: string;            // the person SA (delegator)
  vaultId: string;
  kmsKeyRef: string;        // the per-person KEK (provisioned via spec 276 ap-provision-gcp)
  serverKey: string;        // the host's authorized delegate key/address (binding's allowedServerId surface)
  allowedResources: string[];
  classificationCeiling: string;
  ops: ('read' | 'write')[];
  expiresAt: string;        // ISO
  salt: bigint;
}

/**
 * Build the UNSIGNED `VaultKeyAuthorization` delegation (delegator = person SA, delegate =
 * the host's key) carrying a `VAULT_KEY_USE` caveat, plus the EIP-712 digest the person SA
 * signs in the ceremony. The connected custodian (passkey / SA custody) signs `digest`; the
 * resulting signed delegation is POSTed to `/custody/vault-key/bind`.
 */
export function buildVaultKeyAuthorization(
  env: Pick<VaultKeyEnv, 'CHAIN_ID' | 'DELEGATION_MANAGER'>,
  p: VaultKeyBindingParams,
): { authorization: Delegation; digest: Hex } {
  const caveat = buildVaultKeyUseCaveat({
    vaultId: p.vaultId,
    kmsKeyRef: p.kmsKeyRef,
    resources: p.allowedResources,
    classificationCeiling: p.classificationCeiling,
    ops: p.ops,
    noSubdelegation: true,
  });
  const authorization: Delegation = {
    delegator: p.owner as Address,
    delegate: p.serverKey as Address,
    authority: ROOT_AUTHORITY,
    caveats: [caveat],
    salt: p.salt,
    signature: '0x',
  };
  const digest = hashDelegation(authorization, Number(env.CHAIN_ID), p_delegationManager(env));
  return { authorization, digest };
}

function p_delegationManager(env: Pick<VaultKeyEnv, 'DELEGATION_MANAGER'>): Address {
  return env.DELEGATION_MANAGER as Address;
}

/**
 * Verify a person-SA-signed `VaultKeyAuthorization` against the requested binding params and,
 * on success, persist the `VaultKeyBinding` (the host side of the ceremony). Reuses the REAL
 * verifier — the authorization must carry a matching `VAULT_KEY_USE` caveat AND be signed by
 * the owner SA (ERC-1271 via the UniversalSignatureValidator). Fail-closed on any mismatch.
 * Idempotent: re-binding the same (owner, server) upserts.
 */
/** The Home issues 90 days; anything far beyond that is not a binding a person asked for. */
const MAX_BINDING_DAYS = 400;

/** The signed validity window across EVERY timestamp caveat the authorization carries (audit P1-3): the latest
 *  validAfter and the earliest validUntil, or `none` when it carries no timestamp caveat. A vault that cannot recognise
 *  a timestamp caveat (no TIMESTAMP_ENFORCER configured) cannot bound the term, so it refuses rather than skipping. */
function signedWindow(authorization: Delegation, timestampEnforcer: string | undefined):
  | { ok: true; after: number; until: number | null }
  | { ok: false; reason: string } {
  const enf = (timestampEnforcer ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(enf)) return { ok: false, reason: 'this vault has no TIMESTAMP_ENFORCER configured; it cannot bound an authorization (fail-closed)' };
  let after = 0;
  let until: number | null = null;
  for (const c of authorization?.caveats ?? []) {
    if (c.enforcer?.toLowerCase() !== enf) continue;
    let t: { validAfter: number | bigint; validUntil: number | bigint };
    try { t = decodeTimestampTerms(c.terms) as never; } catch { return { ok: false, reason: 'a timestamp caveat does not decode' }; }
    after = Math.max(after, Number(t.validAfter) * 1000);
    const u = Number(t.validUntil) * 1000;
    if (u > 0) until = until === null ? u : Math.min(until, u);
  }
  return { ok: true, after, until };
}

/** The VAULT_KEY_USE terms the authorization actually carries (what the owner signed), or null. */
function signedVaultKeyUse(authorization: Delegation): ReturnType<typeof decodeVaultKeyUseTerms> | null {
  const caveat = authorization?.caveats?.find((c) => c.enforcer?.toLowerCase() === VAULT_KEY_USE_ENFORCER.toLowerCase());
  if (!caveat) return null;
  try { return decodeVaultKeyUseTerms(caveat.terms); } catch { return null; }
}

export async function verifyAndStoreBinding(
  env: VaultKeyEnv,
  input: Omit<VaultKeyBindingParams, 'serverKey' | 'salt'> & { authorization: Delegation },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (input.allowedResources.length === 0) return { ok: false, reason: 'no resources' };
  if (input.ops.length === 0) return { ok: false, reason: 'no ops' };
  // Hash + persist the WIRE form (salt as string) — canonicalize/JSON.stringify can't serialize
  // a bigint. `input.authorization` keeps salt as bigint for the verifier's hashDelegation.
  const wire = delegationToWire(input.authorization);
  const authorizationHash = (await sha256Hex(canonicalize(wire))) as Sha256;
  // WHAT IS STORED IS WHAT WAS SIGNED. Scope, ops and ceiling arrive in the body beside the authorization and are
  // compared with the signed VAULT_KEY_USE terms: the body may ask for less than was signed, never more or other.
  const signed = signedVaultKeyUse(input.authorization);
  if (!signed) return { ok: false, reason: 'authorization carries no readable VAULT_KEY_USE caveat' };
  if (signed.vaultId !== input.vaultId) return { ok: false, reason: 'vaultId is not the one signed' };
  if (signed.kmsKeyRef !== input.kmsKeyRef) return { ok: false, reason: 'kmsKeyRef is not the one signed' };
  if (signed.classificationCeiling !== input.classificationCeiling) return { ok: false, reason: 'classification ceiling is not the one signed' };
  if (!input.allowedResources.every((r) => signed.resources.includes(r))) return { ok: false, reason: 'a resource is outside the signed scope' };
  if (!input.ops.every((o) => signed.ops.includes(o))) return { ok: false, reason: 'an op is outside the signed scope' };
  // THE AUTHORIZATION MUST NAME THIS VAULT'S KEY (Paul Martel, advisory PR #2 gap (a), 2026-11-20). Otherwise an
  // authorization the owner signed for another server's key could be bound here. Enforced wherever the estate has set
  // its key address (generation 4); production's generation-3 vault predates it and binds as before until then.
  const serverKey = (env.VAULT_KEY_SERVER_DELEGATE ?? '').trim().toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(serverKey) && !/^0x0{40}$/.test(serverKey)) {
    const delegate = String((input.authorization as { delegate?: unknown }).delegate ?? '').toLowerCase();
    if (delegate !== serverKey) return { ok: false, reason: "the authorization's delegate is not this vault's key" };
  }
  // A real date, in the future, at most MAX_BINDING_DAYS out — and, when the authorization carries a signed timestamp
  // caveat, no later than the validUntil the owner signed (audit P1-3): the body may shorten the term, never extend it.
  let until = Date.parse(input.expiresAt);
  if (!Number.isFinite(until) || until <= Date.now()) return { ok: false, reason: 'expiresAt is not a future date' };
  if (until > Date.now() + MAX_BINDING_DAYS * 86_400_000) return { ok: false, reason: `expiresAt is more than ${MAX_BINDING_DAYS} days out` };
  const window = signedWindow(input.authorization, env.TIMESTAMP_ENFORCER);
  if (!window.ok) return { ok: false, reason: window.reason };
  if (window.after > Date.now()) return { ok: false, reason: 'the authorization’s signed validity has not begun' };
  if (window.until !== null) {
    if (window.until <= Date.now()) return { ok: false, reason: 'the authorization’s signed validity has ended' };
    if (until > window.until) until = window.until;
  }
  // REVOCATION IS KEYED ON WHAT WAS SIGNED (audit P1-3): the EIP-712 digest, which a wire differing only in unsigned
  // fields shares. A revoked digest is refused here and again inside the upsert below, so a revoke that lands between
  // the two still wins.
  const authorizationDigest = hashDelegation(input.authorization, Number(env.CHAIN_ID), env.DELEGATION_MANAGER as Address);
  if (await isVaultKeyAuthorizationRevoked(env.DB, authorizationDigest)) {
    console.warn(`[vault-key] bind REFUSED for ${String(input.owner).toLowerCase()}: a revoked authorization was sent again`);
    return { ok: false, reason: 'this authorization was revoked; sign a new one' };
  }
  input = { ...input, expiresAt: new Date(until).toISOString() };
  const candidate: VaultKeyBindingV1 = {
    type: 'VaultKeyBindingV1',
    vaultId: input.vaultId,
    ownerPersonSA: input.owner,
    kmsKeyRef: input.kmsKeyRef,
    allowedServerId: vaultServerId(env),
    allowedResources: input.allowedResources,
    classificationCeiling: input.classificationCeiling,
    ops: input.ops,
    expiresAt: input.expiresAt,
    rotationPolicy: { mode: 'manual', retainPriorKeys: true },
    noSubdelegation: true,
    authorizationRef: `urn:ap:vault-key-auth:${input.owner}`,
    authorizationHash,
  };
  // Validate the authorization end-to-end (caveat match + owner signature) using an
  // in-scope probe request (first authorized resource + op).
  // `trustPin: false`: the candidate's pin was computed from this same authorization just above, so the per-op
  // pin short-circuit does not apply here; bind time always runs the on-chain signature check.
  const verdict = await buildVaultKeyVerifier(env, { trustPin: false }).verify({
    authorization: input.authorization,
    binding: candidate,
    request: {
      vaultId: input.vaultId,
      ownerPersonSA: input.owner,
      serverId: vaultServerId(env),
      resource: input.allowedResources[0]!,
      op: input.ops[0]!,
      classification: input.classificationCeiling,
    },
    now: new Date(),
  });
  if (!verdict.ok) {
    console.warn(`[vault-key] bind REFUSED for ${String(input.owner).toLowerCase()}: ${verdict.reason}`);
    return { ok: false, reason: verdict.reason };
  }
  // The same live authorization keeps the expiry it already has, or an earlier one: re-sending it cannot extend it.
  let expiresAt = input.expiresAt;
  const prior = await getAnyVaultKeyBindingRow(env.DB, input.owner, vaultServerId(env));
  if (prior && !prior.revoked_at && (prior.authorization_digest === authorizationDigest || prior.authorization_hash === authorizationHash)) {
    const priorUntil = Date.parse(prior.expires_at);
    if (Number.isFinite(priorUntil) && priorUntil < until) expiresAt = prior.expires_at;
  }
  console.log(`[vault-key] bind for ${String(input.owner).toLowerCase()} pin=${authorizationHash.slice(0, 16)} ops=${input.ops.join('+')} until=${expiresAt}`);

  const written = await putVaultKeyBindingRow(env.DB, {
    owner_address: input.owner,
    server_id: vaultServerId(env),
    vault_id: input.vaultId,
    kms_key_ref: input.kmsKeyRef,
    allowed_resources: JSON.stringify(input.allowedResources),
    classification_ceiling: input.classificationCeiling,
    ops: JSON.stringify(input.ops),
    expires_at: expiresAt,
    authorization_json: JSON.stringify(wire),
    authorization_hash: authorizationHash,
    authorization_digest: authorizationDigest,
  });
  if (!written) return { ok: false, reason: 'this authorization was revoked; sign a new one' };
  return { ok: true };
}
