// Spec 441 D3/D4 and audit NEW-C2. Remote envelope and relay requirements
// do not select or rotate the separate per-estate person custody root.
export interface EnvelopeSettings {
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
  SUBJECT_SA_MAP?: { get: unknown; put: unknown };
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
    (env.A2A_ALLOW_LOCAL_ENVELOPE_KEY !== undefined && env.A2A_ALLOW_LOCAL_ENVELOPE_KEY !== 'false')
  )) throw new Error('Production requires an explicit managed envelope backend');
}

// Check the actual Worker bindings before any secret is copied into process.env.
export function productionKeysReady(env: RuntimeSettings): boolean {
  if (env.ESTATE_STAGE !== 'production') return true;
  try {
    assertEnvelopeBackend(env, env.A2A_KMS_BACKEND ?? '');
    const address = (v?: string) => typeof v === 'string' && /^0x[0-9a-f]{40}$/i.test(v) && !/^0x0{40}$/i.test(v);
    if (env.PAYMASTER !== undefined && (!address(env.PAYMASTER) ||
        !address(env.PAYMASTER_VERIFYING_SIGNER) || typeof env.OPS?.prepare !== 'function')) return false;
    const relay = env.A2A_RELAYER_KMS_BACKEND ?? env.A2A_KMS_BACKEND;
    return (relay === 'agentic-kms' || relay === 'gcp-kms' || relay === 'aws-kms') &&
      !env.A2A_MASTER_PRIVATE_KEY && typeof env.SUBJECT_SA_MAP?.get === 'function' &&
      typeof env.SUBJECT_SA_MAP.put === 'function';
  } catch { return false; }
}
