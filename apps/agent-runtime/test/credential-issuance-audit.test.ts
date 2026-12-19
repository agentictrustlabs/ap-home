import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEvent, type RequiredAuditSink } from '@agenticprimitives/audit';
import { realChainEnv } from './helpers/audit-store.js';
import { mintAuditedIssuanceEvidence } from '../src/credential-issuance-audit.js';
import { credentialIssuerDeps } from '../src/credential-issuer-deps.js';

const fixture = vi.hoisted(() => ({
  mint: vi.fn(async () => 'fixture-evidence'),
  sign: vi.fn(async () => new Uint8Array([9])),
}));
vi.mock('../src/akcs.js', () => ({ isAgenticKms: () => true, agenticKmsConfig: () => ({}) }));
vi.mock('@agenticprimitives/delegation', () => ({
  createEs256EvidenceMinter: () => ({ mint: fixture.mint }),
}));
vi.mock('@agenticprimitives/key-custody', () => ({
  createAkcsEs256Signer: async (config: { auditSink?: RequiredAuditSink }) => ({
    publicJwk: () => ({ kty: 'EC' }),
    // Only simulate the provider. Its required sink and chain writer are real.
    sign: async () => {
      const signature = await fixture.sign();
      expect(config.auditSink?.durability).toBe('required');
      await config.auditSink!.write(buildEvent({ action: 'key-custody.sign', outcome: 'success' }));
      return signature;
    },
  }),
}));
const config = {
  ISSUANCE_EVIDENCE_ES256_KEY: 'unused-by-mock', ISSUANCE_EVIDENCE_ISSUER: 'test', ISSUANCE_EVIDENCE_AUDIENCE: 'test',
};
const claims = { digest: '0x' + 'a'.repeat(64), issuer_key_id: 'fixture-facet', credential_type: 'fixture-claim' };
const evidence = { evidenceToken: 'fixture-evidence', audience: 'fixture-facet' };
describe('issuer audit durability (ARCH-H5)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records only a digest before releasing evidence and binds the signer to the same required store', async () => {
    const { env, rows, actions } = await realChainEnv();
    const issuer = credentialIssuerDeps({ ...config, ...env })!;
    await expect(issuer.mintIssuanceEvidence('fixture-subject', claims)).resolves.toBe(evidence.evidenceToken);
    expect(actions()).toEqual(['credential.issuance-evidence.mint']);
    expect(rows()[0]?.digest).toBe(claims.digest);
    expect(JSON.stringify(rows())).not.toMatch(/fixture-|unused-by-mock/);
    await expect(issuer.issuingSign('test', new Uint8Array(), evidence)).resolves.toEqual(new Uint8Array([9]));
    expect(actions()).toEqual(['credential.issuance-evidence.mint', 'key-custody.sign']);
  });

  it('no required store prevents minting and signing even when public key lookup succeeded', async () => {
    const { env } = await realChainEnv();
    for (const bindings of [{}, { OPS: env.OPS, DB: env.OPS }, { AUDIT_CHAIN: env.AUDIT_CHAIN, DB: env.OPS }]) {
      const issuer = credentialIssuerDeps({ ...config, ...bindings })!;
      await expect(issuer.issuerPublicJwk('test')).resolves.toEqual({ kty: 'EC' });
      await expect(issuer.mintIssuanceEvidence('test', claims)).rejects.toThrow('required issuer audit unavailable');
      await expect(issuer.issuingSign('test', new Uint8Array(), evidence)).rejects.toThrow('required issuer audit unavailable');
    }
    expect(fixture.mint).not.toHaveBeenCalled();
    expect(fixture.sign).not.toHaveBeenCalled();
  });

  it('a failed append withholds both outputs without retrying the operations', async () => {
    const { env, d, rows } = await realChainEnv();
    const issuer = credentialIssuerDeps({ ...config, ...env })!;
    d.failInserts = true;
    await expect(issuer.mintIssuanceEvidence('test', claims)).rejects.toThrow('required issuer audit failed, evidence withheld');
    await expect(issuer.issuingSign('test', new Uint8Array(), evidence)).rejects.toThrow();
    expect(fixture.mint).toHaveBeenCalledOnce();
    expect(fixture.sign).toHaveBeenCalledOnce();
    expect(rows()).toHaveLength(0);
  });

  it('the shared wallet and issuer path refuses a missing acknowledgement or a write failure without backend details', async () => {
    for (const write of [async () => undefined, async () => { throw new Error('private detail'); }]) {
      const sink = { durability: 'required', write } as unknown as RequiredAuditSink;
      await expect(mintAuditedIssuanceEvidence(sink, () => fixture, 'test', claims))
        .rejects.toEqual(new Error('required issuer audit failed, evidence withheld'));
    }
  });
});
