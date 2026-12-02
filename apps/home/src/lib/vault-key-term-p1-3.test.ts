// Audit 2026-12-02 P1-3 (Home half) — the vault-key authorization the owner signs carries its own term: a timestamp
// caveat whose validUntil is the binding's expiresAt, so the vault bounds the binding by what was signed.
import { describe, it, expect } from 'vitest';
import { decodeTimestampTerms } from '@agenticprimitives/delegation';
import { buildVaultKeyAuthorization } from './delegation';
import { CONTRACTS } from './chain';

describe('the vault-key authorization signs its own term (audit P1-3)', () => {
  it('carries a timestamp caveat whose validUntil is the expiresAt it returns, inside the signed digest', () => {
    const { delegation, expiresAt } = buildVaultKeyAuthorization('0x1111111111111111111111111111111111111111', {
      vaultId: 'v', kmsKeyRef: 'k', serverKey: '0x2222222222222222222222222222222222222222', allowedResources: ['vault:*'],
      classificationCeiling: 'restricted', ops: ['read', 'write'], validitySeconds: 3600,
    });
    const ts = delegation.caveats.filter((c) => c.enforcer.toLowerCase() === CONTRACTS.timestampEnforcer.toLowerCase());
    expect(ts).toHaveLength(1);
    const t = decodeTimestampTerms(ts[0]!.terms);
    expect(Number(t.validUntil) * 1000).toBe(Date.parse(expiresAt));
    expect(Number(t.validUntil)).toBeGreaterThan(Date.now() / 1000);
  });
});
