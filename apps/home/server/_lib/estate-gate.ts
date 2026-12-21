// THE ESTATE'S GATE — one key in the estate's key vault, never a key in this Home's environment.
//
// A Home vouches twice: a CLAIM TICKET for a name (verified by the Commons subregistry) and a PAYMENT (verified by
// EstateCredits on the town's chain). Both are EIP-712 under different domains, so one key safely signs both: a
// ticket can never pass as a payment. That key is `<estate>-home-gate` in the estate's AKCS tenant; this Home is a
// caller bound to it ALONE (purpose `home-gate`, signing purpose `EIP712`) — it cannot touch the relay or the
// interactions key that custodies the estate's agents and treasury. Every signature is an audited vault operation.
//
// Estates built before this read their two raw gate keys (ESTATE_PAYMENT_GATE_PRIVATE_KEY, NAMING_GATE_PRIVATE_KEY)
// until they are moved: that is the ONLY reason those names are still read, and the vault wins when both are set.
import { buildSignerBackend, loadSecret, staticTokenProvider, type AkcsProtectionLevel } from '@agenticprimitives/key-custody';
import { createKmsViemAccount, PER_ACT_SIGNING_PURPOSES } from '@agenticprimitives/key-custody/kms-viem';
import type { Address, Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export interface GateEnv {
  AKCS_BASE_URL?: string;
  AKCS_TENANT_ID?: string;
  AKCS_TOKEN?: string;
  AKCS_HOME_GATE_KEY_ID?: string;
  AKCS_ACCEPTED_PROTECTION_LEVELS?: string;
  /** legacy: estates built before the gate moved into the vault */
  ESTATE_PAYMENT_GATE_PRIVATE_KEY?: string;
  /** legacy: estates built before the gate moved into the vault */
  NAMING_GATE_PRIVATE_KEY?: string;
}

export interface GateSigner {
  address: Address;
  /** where the key is: the estate's key vault, or a legacy key in the environment */
  where: 'vault' | 'env';
  signTypedData: LocalAccount['signTypedData'];
}

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
let cached: { keyId: string; signer: Promise<GateSigner> } | null = null;

/** True when this Home's gate is the vault key (the build sets AKCS_HOME_GATE_KEY_ID). */
export const gateInVault = (env: GateEnv): boolean => Boolean((env.AKCS_HOME_GATE_KEY_ID ?? '').trim());

function vaultGate(env: GateEnv): Promise<GateSigner> {
  const keyId = (env.AKCS_HOME_GATE_KEY_ID ?? '').trim();
  if (cached?.keyId === keyId) return cached.signer;
  const need = (k: keyof GateEnv) => { const v = (env[k] ?? '').trim(); if (!v) throw new Error(`${k} is not set: the vault gate needs it`); return v; };
  const signer = (async (): Promise<GateSigner> => {
    const backend = buildSignerBackend({
      backend: 'agentic-kms',
      agenticKms: {
        baseUrl: need('AKCS_BASE_URL'),
        tenantId: need('AKCS_TENANT_ID'),
        tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(need('AKCS_TOKEN'))),
        acceptedProtectionLevels: (env.AKCS_ACCEPTED_PROTECTION_LEVELS ?? 'CVM_DERIVED,CVM_WRAPPED').split(',').map((s) => s.trim()).filter(Boolean) as AkcsProtectionLevel[],
        signingPurpose: 'EIP712',
      },
      config: { agenticKeyId: keyId },
    });
    const account = await createKmsViemAccount(backend, { purposes: PER_ACT_SIGNING_PURPOSES });
    return { address: account.address, where: 'vault', signTypedData: account.signTypedData.bind(account) };
  })();
  cached = { keyId, signer };
  signer.catch(() => { if (cached?.signer === signer) cached = null; });
  return signer;
}

/** The gate for `use`, or null when this Home has none. The vault key serves both uses. */
export async function gateSigner(env: GateEnv, use: 'payment' | 'naming'): Promise<GateSigner | null> {
  if (gateInVault(env)) return vaultGate(env);
  const raw = ((use === 'payment' ? env.ESTATE_PAYMENT_GATE_PRIVATE_KEY : env.NAMING_GATE_PRIVATE_KEY) ?? '').trim();
  if (!KEY_RE.test(raw)) return null;
  const a = privateKeyToAccount(raw as Hex);
  return { address: a.address, where: 'env', signTypedData: a.signTypedData.bind(a) };
}

/** The gate's address only (public), or null. */
export async function gateAddressOf(env: GateEnv, use: 'payment' | 'naming'): Promise<Address | null> {
  return (await gateSigner(env, use).catch(() => null))?.address ?? null;
}
