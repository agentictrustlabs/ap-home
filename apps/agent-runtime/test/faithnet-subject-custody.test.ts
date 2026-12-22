import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';
import { LocalSecp256k1Signer } from '@agenticprimitives/key-custody/local';
import { custodyDerivationOpts } from '../src/akcs.js';
import { deriveSubjectCustodian } from '../src/custody-oidc.js';
import app, { subjectAuditSink, type Env } from '../src/index.js';
import { realChainEnv } from './helpers/audit-store.js';

const settings = {
  A2A_KMS_BACKEND: 'agentic-kms', A2A_RELAYER_KMS_BACKEND: 'agentic-kms',
  A2A_CUSTODY_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_MASTER_KEY: 'false',
};
const subject = { iss: 'https://issuer.invalid', sub: 'synthetic' };
const digest = ('0x' + '42'.repeat(32)) as `0x${string}`;
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('restricts the dedicated path to explicitly configured settings and requires an audit binding', () => {
  expect(custodyDerivationOpts(settings).localSubjectCustody).toBe('explicit-root');
  expect(custodyDerivationOpts({ ...settings, A2A_ALLOW_LOCAL_MASTER_KEY:'true' }).localSubjectCustody).toBeUndefined();
  expect(() => custodyDerivationOpts({ ...settings, A2A_KMS_BACKEND:'local-aes' })).toThrow(/managed/);
  expect(() => custodyDerivationOpts({ ...settings, A2A_RELAYER_KMS_BACKEND:'local-aes' })).toThrow(/managed/);
  expect(() => subjectAuditSink(settings as Env)).toThrow(/audit unavailable/);
  const omitted = { ...settings, A2A_ALLOW_LOCAL_MASTER_KEY: undefined };
  expect(custodyDerivationOpts(omitted).localSubjectCustody).toBe('explicit-root');
  expect(() => subjectAuditSink({ ...omitted, DB: {} } as Env)).toThrow(/audit unavailable/);
});

it('every runtime derivation supplies the subject audit sink including address-only resolution', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const calls = [...src.matchAll(/await deriveSubjectCustodian\([^;]+?\}\)/g)];
  expect(calls).toHaveLength(15);
  for (const [call] of calls) {
    expect(call).toContain('auditSink: subjectAuditSink(');
    expect(call).toContain('A2A_CUSTODY_ROOT_KEY');
  }
});

it('preserves synthetic derived addresses and withholds a signature when the chain write fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { d, env, actions } = await realChainEnv();
  const root = generatePrivateKey();
  const worker = { ...env, ...settings, ALLOWED_ORIGINS:'https://app.invalid' } as Env;
  const options = { ...custodyDerivationOpts(worker), auditSink:subjectAuditSink(worker) };
  try {
    vi.stubEnv('NODE_ENV', 'test');
    for (const name of [...Object.keys(settings), 'A2A_MASTER_PRIVATE_KEY', 'A2A_ALLOW_LOCAL_ENVELOPE_KEY']) {
      vi.stubEnv(name, undefined);
    }
    const original = await deriveSubjectCustodian(subject, root, { backend:'local-aes', rotation:0 });
    const rotated = await deriveSubjectCustodian(subject, root, { backend:'local-aes', rotation:2 });
    // Exercise the real request bridge before calling the installed provider.
    await app.fetch(new Request('https://runtime.invalid/auth/csrf'), worker);
    expect(process.env.NODE_ENV).toBe('production');
    expect(process.env.A2A_ALLOW_LOCAL_MASTER_KEY).toBe('false');
    expect(process.env.A2A_ALLOW_LOCAL_ENVELOPE_KEY).toBe('false');
    expect(() => subjectAuditSink({ ...worker, A2A_INTERNAL_MARKER: ' ' })).toThrow(/audit unavailable/);
    expect(() => new LocalSecp256k1Signer({ privateKeyHex:root })).toThrow(/refuses/);
    await expect(deriveSubjectCustodian(subject, root, custodyDerivationOpts(worker))).rejects.toThrow(/audit/);
    const actor = await deriveSubjectCustodian(subject, root, options);
    expect(actor.cSub).toBe(original.cSub);
    expect((await deriveSubjectCustodian(subject, root, { ...options, rotation:2 })).cSub).toBe(rotated.cSub);
    await expect(actor.sign(digest)).resolves.toMatch(/^0x[0-9a-f]{130}$/i);
    expect(actions()).toEqual(['key-custody.sign']);
    d.failInserts = true;
    await expect(actor.sign(digest)).rejects.toThrow(/signature withheld/);
    expect(actions()).toEqual(['key-custody.sign']);
  } finally { d.sqlite.close(); }
});
