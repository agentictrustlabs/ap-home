import { describe, expect, it, vi } from 'vitest';
import { assertEnvelopeBackend, productionKeysReady } from '../src/production-keys.js';
import app, { assertSubjectSaStable, type Env } from '../src/index.js';
import { storeFederatedToken } from '../src/fed-token.js';

const example = '0x' + 'a'.repeat(40);
const next = '0x' + 'b'.repeat(40);
const base = {
  ESTATE_STAGE: 'production', CHAIN_ID: '31337', AGENT_ACCOUNT_FACTORY: example, A2A_KMS_BACKEND: 'agentic-kms',
  SUBJECT_SA_MAP: { get: async () => example, put: async () => {} },
};

describe('production key controls', () => {
  it('refuses unsafe Worker bindings before handling requests', async () => {
    expect(productionKeysReady(base)).toBe(true);
    expect(productionKeysReady({ ...base, PAYMASTER: example, PAYMASTER_VERIFYING_SIGNER: next,
      OPS: { prepare() {} } })).toBe(true);
    for (const change of [
      { PAYMASTER: example }, { PAYMASTER: example, PAYMASTER_VERIFYING_SIGNER: '0x'+'0'.repeat(40) },
      { PAYMASTER: example, PAYMASTER_VERIFYING_SIGNER: next },
      { A2A_MASTER_PRIVATE_KEY: 'synthetic-value' }, { A2A_KMS_BACKEND: undefined },
      { SUBJECT_SA_MAP: undefined }, { A2A_KMS_BACKEND: 'local-aes' }, { A2A_KMS_BACKEND: 'unknown' },
      { A2A_RELAYER_KMS_BACKEND: 'local-aes' }, { A2A_ALLOW_LOCAL_ENVELOPE_KEY: 'true' },
    ]) {
      const env = { ...base, ...change };
      expect(productionKeysReady(env)).toBe(false);
      const response = await app.fetch(new Request('https://example.test/auth/csrf'), env as unknown as Env);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok:false, error:'production_key_configuration_incomplete' });
    }
    expect(productionKeysReady({ ...base, ESTATE_STAGE: 'development', A2A_RELAYER_KMS_BACKEND: 'local-aes' })).toBe(true);
  });

  it('never substitutes local encryption for missing or incomplete remote settings', async () => {
    const put = vi.fn();
    const env = { ...base, A2A_KMS_BACKEND: 'gcp-kms', FED_TOKENS: { put } as unknown as KVNamespace };
    await expect(storeFederatedToken(env, example as never, {access:'synthetic',refresh:null},60,null,'')).rejects.toThrow(/incomplete/);
    expect(put).not.toHaveBeenCalled();
    expect(() => assertEnvelopeBackend({ ...env, GCP_KMS_ENCRYPT_KEY_NAME:'key', GCP_SERVICE_ACCOUNT_JSON:'{}' },'gcp-kms')).not.toThrow();
    expect(() => assertEnvelopeBackend({ ESTATE_STAGE:'production' },'agentic-kms')).toThrow();
    expect(() => assertEnvelopeBackend({},'unknown')).toThrow();
    expect(() => assertEnvelopeBackend({ ESTATE_STAGE:'development' },'local-aes')).not.toThrow();
  });

  it('does not replace existing subject records on drift or corruption', async () => {
    for (const prior of [example, '']) {
      const put = vi.fn();
      const env = { ...base, SUBJECT_SA_MAP:{get:async () => prior,put} } as unknown as Env;
      const result = await assertSubjectSaStable(env,'issuer','person',next);
      expect(result).toMatch(/disagree/);
      expect(result).not.toContain(example);
      expect(result).not.toContain(next);
      expect(put).not.toHaveBeenCalled();
    }
    const missing = { ...base, SUBJECT_SA_MAP:undefined } as unknown as Env;
    await expect(assertSubjectSaStable(missing,'issuer','person',example)).rejects.toThrow(/unavailable/);
    expect(await assertSubjectSaStable(base as unknown as Env,'issuer','person',example)).toBeNull();
    const put = vi.fn();
    const env = {...base,SUBJECT_SA_MAP:{get:async () => null,put}} as unknown as Env;
    await expect(assertSubjectSaStable(env,'issuer','person',example)).rejects.toThrow(/unavailable/);
    expect(put).not.toHaveBeenCalled();
    expect(await assertSubjectSaStable({ ...env, ESTATE_STAGE:'development' },'issuer','person',example)).toBeNull();
    expect(put).toHaveBeenCalledOnce();
  });
});
