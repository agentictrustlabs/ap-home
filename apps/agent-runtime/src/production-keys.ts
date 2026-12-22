// Spec 441 D3/D4 and audit NEW-C2. Remote envelope and relay requirements
// do not select or rotate the separate per-estate person custody root.
import type { AkcsEnv } from './akcs.js';

export interface EnvelopeSettings extends AkcsEnv {
  ESTATE_STAGE?: string;
  A2A_KMS_BACKEND?: string;
  A2A_ALLOW_LOCAL_ENVELOPE_KEY?: string;
  GCP_KMS_ENCRYPT_KEY_NAME?: string;
  GCP_SERVICE_ACCOUNT_JSON?: string;
}

interface RuntimeSettings extends EnvelopeSettings {
  PAYMASTER?: string;
  PAYMASTER_VERIFYING_SIGNER?: string;
  OPS?: { prepare: unknown };
  A2A_RELAYER_KMS_BACKEND?: string;
  A2A_MASTER_PRIVATE_KEY?: string;
  A2A_CUSTODY_ROOT_KEY?: string;
  A2A_CUSTODY_KMS_BACKEND?: string;
  A2A_ALLOW_LOCAL_MASTER_KEY?: string;
  A2A_INTERACTIONS_SESSION_PRIVATE_KEY?: string;
  GCP_KMS_KEY_NAME?: string;
  SUBJECT_SA_MAP?: { get: unknown; put: unknown };
}

function managedAkcs(env: AkcsEnv): boolean {
  if (!env.AKCS_TENANT_ID?.trim() || !env.AKCS_TOKEN?.trim()) return false;
  try {
    const url = new URL(env.AKCS_BASE_URL ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false;
  } catch { return false; }
  const levels = env.AKCS_ACCEPTED_PROTECTION_LEVELS ?? 'CVM_DERIVED,CVM_WRAPPED';
  return levels.split(',').every(v => ['CVM_DERIVED', 'CVM_WRAPPED', 'AZURE_HSM_DIRECT'].includes(v.trim()));
}

function managedGoogle(env: EnvelopeSettings): boolean {
  try {
    const credential = JSON.parse(env.GCP_SERVICE_ACCOUNT_JSON ?? '');
    return typeof credential?.client_email === 'string' && !!credential.client_email.trim() &&
      typeof credential.private_key === 'string' && !!credential.private_key.trim();
  } catch { return false; }
}

export function assertEnvelopeBackend(env: EnvelopeSettings, backend: string): void {
  if (backend === 'gcp-kms') {
    if (!env.GCP_KMS_ENCRYPT_KEY_NAME?.trim() || !env.GCP_SERVICE_ACCOUNT_JSON?.trim()) {
      throw new Error('Managed GCP envelope configuration is incomplete');
    }
  } else if (backend !== 'agentic-kms' && backend !== 'local-aes') {
    throw new Error('Unknown envelope backend');
  }
  if (env.ESTATE_STAGE === 'production' && (
    backend === 'local-aes' || env.A2A_KMS_BACKEND !== backend ||
    (backend === 'agentic-kms' && !managedAkcs(env)) ||
    (backend === 'gcp-kms' && !managedGoogle(env)) ||
    (env.A2A_ALLOW_LOCAL_ENVELOPE_KEY !== undefined && env.A2A_ALLOW_LOCAL_ENVELOPE_KEY !== 'false')
  )) throw new Error('Production requires an explicit managed envelope backend');
}

// Check the actual Worker bindings before any secret is copied into process.env.
export function productionKeysReady(env: RuntimeSettings): boolean {
  if (env.ESTATE_STAGE === undefined || env.ESTATE_STAGE === 'development') return true;
  if (env.ESTATE_STAGE !== 'production') return false;
  try {
    assertEnvelopeBackend(env, env.A2A_KMS_BACKEND ?? '');
    const address = (v?: string) => typeof v === 'string' && /^0x[0-9a-f]{40}$/i.test(v) && !/^0x0{40}$/i.test(v);
    if (env.PAYMASTER !== undefined && (!address(env.PAYMASTER) ||
        !address(env.PAYMASTER_VERIFYING_SIGNER) || typeof env.OPS?.prepare !== 'function')) return false;
    const relay = env.A2A_RELAYER_KMS_BACKEND ?? env.A2A_KMS_BACKEND;
    if (relay === 'agentic-kms') {
      if (!managedAkcs(env) || !env.AKCS_RELAY_KEY_ID?.trim()) return false;
    } else if (relay === 'gcp-kms') {
      if (!managedGoogle(env) || !env.GCP_KMS_KEY_NAME?.trim()) return false;
    } else return false;
    if (env.A2A_MASTER_PRIVATE_KEY || env.A2A_INTERACTIONS_SESSION_PRIVATE_KEY ||
        (env.A2A_ALLOW_LOCAL_MASTER_KEY !== undefined && env.A2A_ALLOW_LOCAL_MASTER_KEY !== 'false')) return false;
    // No provider switch as a side effect of a change to the relay (spec 441 D4).
    if (env.A2A_CUSTODY_KMS_BACKEND !== 'local-aes' ||
        !/^(?:0x)?(?:[a-fA-F0-9]{2}){32,}$/.test(env.A2A_CUSTODY_ROOT_KEY ?? '') ||
        /^(?:0x)?0+$/.test(env.A2A_CUSTODY_ROOT_KEY ?? '')) return false;
    return typeof env.SUBJECT_SA_MAP?.get === 'function';
  } catch { return false; }
}
