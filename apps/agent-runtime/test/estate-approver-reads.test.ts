import { describe, expect, it, vi } from 'vitest';
import { estateApproverReads } from '../src/evidence/estate-approver-reads.js';

describe('the approver’s read of the approved badge', () => {
  const order = { operation: '0x' + '1'.repeat(64) } as never;
  it('hands the host the facet’s five public fields, never the whole signed facet document', async () => {
    // What `facetLiveness` gives for a live facet: the anchored document, with its type and dates.
    const anchored = { type: 'IssuerKeyFacetV1', subjectAgent: '0x' + 'a'.repeat(40), keyId: 'issuer-key:vc-jose:e-connect-1', suite: 'es256-vc-jose',
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, credentialTypes: ['OpenBadgeCredential', 'urn:ap:EstateMembership'], validFrom: '2026-01-01T00:00:00.000Z' };
    const approvedBadge = vi.fn(async () => null);
    const reads = estateApproverReads({ kept: async () => null, approvedBadge }, { facet: async () => anchored as never });
    await reads.readApprovedBadge(order);
    expect(approvedBadge).toHaveBeenCalledWith(order.operation, { subjectAgent: anchored.subjectAgent, keyId: anchored.keyId, suite: anchored.suite,
      publicKeyJwk: anchored.publicKeyJwk, credentialTypes: anchored.credentialTypes });
    expect(Object.keys(approvedBadge.mock.calls[0]![1]).sort()).toEqual(['credentialTypes', 'keyId', 'publicKeyJwk', 'subjectAgent', 'suite']);
  });
  it('asks the host for nothing when the facet is not live', async () => {
    const approvedBadge = vi.fn(async () => null);
    expect(await estateApproverReads({ kept: async () => null, approvedBadge }, { facet: async () => null }).readApprovedBadge(order)).toBeNull();
    expect(approvedBadge).not.toHaveBeenCalled();
  });
});
