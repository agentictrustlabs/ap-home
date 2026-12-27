// THE ESTATE'S OWN VAULT KEYS AS ACCOUNTS, for an operator's change to a built estate (ap-home #284).
//
// After the build's `vault-custody` step, the estate's agents and treasury answer only to the key vault's interactions
// key, and no local key exists. A later change to the estate's payments (a rule, a limit) signs through the vault
// itself: the town operator's Azure sign-in mints the estate runtime's caller token IN MEMORY (kms.mts `mintToken`,
// the same way the build does), and the two keys the runtime signs with become viem accounts:
//   custodian — AKCS_INTERACTIONS_KEY_ID, signs userOp hashes (ERC4337_USER_OPERATION: EIP-191 over the hash, as the
//               runtime does — this key holds seats, so it never asks for RAW_32_BYTE_DIGEST; spec 441 W6);
//   relayer   — AKCS_RELAY_KEY_ID, pays gas (EIP155_TRANSACTION, self-declared by signTransaction).
// No raw key is made, read or written. The token lives only in this process and is never printed.
import { buildSignerBackend, staticTokenProvider, loadSecret } from '@agenticprimitives/key-custody';
import { createKmsViemAccount } from '@agenticprimitives/key-custody/kms-viem';
import type { LocalAccount } from 'viem';

export interface VaultSettings {
  /** The runtime's AKCS settings (its wrangler vars): base URL, tenant, key ids, accepted protection levels. */
  AKCS_BASE_URL?: string;
  AKCS_TENANT_ID?: string;
  AKCS_INTERACTIONS_KEY_ID?: string;
  AKCS_RELAY_KEY_ID?: string;
  AKCS_ACCEPTED_PROTECTION_LEVELS?: string;
}

/** What is missing from the runtime's settings for the vault path; empty when it can run. Pure. */
export function vaultSettingsMissing(v: VaultSettings): string[] {
  return (['AKCS_BASE_URL', 'AKCS_TENANT_ID', 'AKCS_INTERACTIONS_KEY_ID', 'AKCS_RELAY_KEY_ID'] as const).filter((k) => !(v[k] ?? '').trim());
}

export async function estateVaultAccounts(v: VaultSettings, token: string): Promise<{ custodian: LocalAccount; relayer: LocalAccount }> {
  const missing = vaultSettingsMissing(v);
  if (missing.length) throw new Error(`the estate runtime's settings lack ${missing.join(', ')}: this estate does not sign through its key vault`);
  const levels = (v.AKCS_ACCEPTED_PROTECTION_LEVELS ?? 'CVM_DERIVED,CVM_WRAPPED').split(',').map((s) => s.trim()).filter(Boolean);
  const account = (keyId: string, signingPurpose: string) => createKmsViemAccount(buildSignerBackend({
    backend: 'agentic-kms',
    agenticKms: {
      baseUrl: v.AKCS_BASE_URL!, tenantId: v.AKCS_TENANT_ID!,
      tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(token)),
      acceptedProtectionLevels: levels as never, signingPurpose: signingPurpose as never,
    },
    config: { agenticKeyId: keyId },
  } as never)) as Promise<LocalAccount>;
  const [custodian, relayer] = await Promise.all([
    account(v.AKCS_INTERACTIONS_KEY_ID!.trim(), 'ERC4337_USER_OPERATION'),
    account(v.AKCS_RELAY_KEY_ID!.trim(), 'PERSONAL_SIGN_DIGEST'),
  ]);
  return { custodian, relayer };
}

/**
 * The PUBLIC keys of the estate's issuing keys (spec 461 §8.2), read through the ISSUER caller's token — the one caller
 * the key vault lets see them (kms.mts bindIssuer: `key-public-key` on the two `issuer-key:` purposes only). Nothing is
 * signed here; the token lives only in this process.
 */
export async function issuerPublicJwks<S extends string>(v: VaultSettings, issuerToken: string, keys: Record<S, string>): Promise<Record<S, { kty: 'EC'; crv: 'P-256'; x: string; y: string }>> {
  const missing = (['AKCS_BASE_URL', 'AKCS_TENANT_ID'] as const).filter((k) => !(v[k] ?? '').trim());
  if (missing.length) throw new Error(`the estate runtime's settings lack ${missing.join(', ')}`);
  const { createAkcsEs256Signer } = await import('@agenticprimitives/key-custody');
  const levels = (v.AKCS_ACCEPTED_PROTECTION_LEVELS ?? 'CVM_DERIVED,CVM_WRAPPED').split(',').map((s) => s.trim()).filter(Boolean);
  const cfg = { baseUrl: v.AKCS_BASE_URL!, tenantId: v.AKCS_TENANT_ID!, tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(issuerToken)), acceptedProtectionLevels: levels as never };
  const out = {} as Record<S, { kty: 'EC'; crv: 'P-256'; x: string; y: string }>;
  for (const [suite, keyId] of Object.entries(keys) as Array<[S, string]>) {
    const jwk = (await createAkcsEs256Signer(cfg as never, { keyId })).publicJwk();
    out[suite] = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
  }
  return out;
}

/**
 * The ADDRESS of one secp256k1 key in the estate's tenant, read through a caller allowed that key's purpose (the
 * issuance approver's key A through the approver's own caller: kms.mts `bindApprover`). Nothing is signed here; the
 * token lives only in this process.
 */
export async function vaultKeyAddress(v: VaultSettings, token: string, keyId: string, signingPurpose: string): Promise<`0x${string}`> {
  const missing = (['AKCS_BASE_URL', 'AKCS_TENANT_ID'] as const).filter((k) => !(v[k] ?? '').trim());
  if (missing.length) throw new Error(`the estate runtime's settings lack ${missing.join(', ')}`);
  const levels = (v.AKCS_ACCEPTED_PROTECTION_LEVELS ?? 'CVM_DERIVED,CVM_WRAPPED').split(',').map((s) => s.trim()).filter(Boolean);
  const account = await createKmsViemAccount(buildSignerBackend({
    backend: 'agentic-kms',
    agenticKms: { baseUrl: v.AKCS_BASE_URL!, tenantId: v.AKCS_TENANT_ID!, tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(token)), acceptedProtectionLevels: levels as never, signingPurpose: signingPurpose as never },
    config: { agenticKeyId: keyId },
  } as never)) as LocalAccount;
  if (!/^0x[0-9a-fA-F]{40}$/.test(account.address)) throw new Error('the key service returned no address for that key');
  return account.address.toLowerCase() as `0x${string}`;
}
