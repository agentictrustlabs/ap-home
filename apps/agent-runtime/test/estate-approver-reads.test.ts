import { describe, expect, it, vi } from 'vitest';
import { estateApproverReads } from '../src/evidence/estate-approver-reads.js';

describe('the approver’s read of the approved badge', () => {
  const order = { operation: '0x' + '1'.repeat(64) } as never;
  it('puts in the facet’s five public fields, never the whole signed facet document', async () => {
    // What `facetLiveness` gives for a live facet: the anchored document, with its type and dates.
    const anchored = { type: 'IssuerKeyFacetV1', subjectAgent: '0x' + 'a'.repeat(40), keyId: 'issuer-key:vc-jose:e-connect-1', suite: 'es256-vc-jose',
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, credentialTypes: ['OpenBadgeCredential', 'urn:ap:EstateMembership'], validFrom: '2026-01-01T00:00:00.000Z' };
    const badge = { credential: { id: 'c' }, definition: { d: 1 }, policy: { p: 1 }, reservation: { operation: '0x' + '1'.repeat(64) } };
    const kept = vi.fn(async () => ({ type: 'member', connection: {}, evidence: { kind: 'custody-session' }, badge }) as never);
    const reads = estateApproverReads({ kept }, { facet: async () => anchored as never });
    // The observation and the badge come from ONE reading of the record in one approval (spec 466 L57).
    await reads.readConnection(order);
    expect(await reads.readApprovedBadge(order)).toEqual({ ...badge, facet: { subjectAgent: anchored.subjectAgent, keyId: anchored.keyId, suite: anchored.suite,
      publicKeyJwk: anchored.publicKeyJwk, credentialTypes: anchored.credentialTypes } });
    expect(kept).toHaveBeenCalledTimes(1);
    // Another operation, and another approval, each read for themselves.
    await reads.readApprovedBadge({ operation: '0x' + '2'.repeat(64) } as never);
    await estateApproverReads({ kept }, { facet: async () => anchored as never }).readApprovedBadge(order);
    expect(kept).toHaveBeenCalledTimes(3);
  });
  it('has no badge when the facet is not live, or the record is gone', async () => {
    const badge = { credential: {}, definition: {}, policy: {}, reservation: {} };
    const kept = async () => ({ type: 'member', connection: {}, evidence: { kind: 'custody-session' }, badge }) as never;
    expect(await estateApproverReads({ kept }, { facet: async () => null }).readApprovedBadge(order)).toBeNull();
    expect(await estateApproverReads({ kept: async () => null }, { facet: async () => ({ keyId: 'k' }) as never }).readApprovedBadge(order)).toBeNull();
  });
});
