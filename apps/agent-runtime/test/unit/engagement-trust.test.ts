// Spec 384 W4 — the trust-graph read is EVIDENCE beside an offer, never a score, never a filter.
import { describe, expect, it } from 'vitest';
import { RELATIONSHIP_TYPE } from '@agenticprimitives/agent-relationships';
import { asTrustGraphReadV1, trustGraphRead, trustGraphReadV2 } from '../../src/engagement-trust.js';

const REQ = '0x3b99f2b452766de5df0dbcdfc676f27257151333' as const;
const SVC = '0x309b2a566e93cc77aabe895d0ec2702c36856ebd' as const;
const STRANGER = '0x6fece74d0000000000000000000000000000cafe' as const;

const fabric = (trust: Record<string, { relationships?: unknown[]; attestations?: unknown[] }>) => async (path: string) => {
  const key = decodeURIComponent(/key=([^&]*)/.exec(path)?.[1] ?? '').toLowerCase();
  const body = trust[key];
  return body ? new Response(JSON.stringify({ ok: true, ...body }), { status: 200 }) : new Response('not found', { status: 404 });
};

describe('trustGraphRead — evidence, never a score', () => {
  it('a provider with an edge to the requester and valid attestations reads them as lines, and never a number over them', async () => {
    const read = await trustGraphRead(fabric({ [SVC]: {
      relationships: [{ edgeId: 'e1', relationshipType: 'RECOMMENDS', counterparty: REQ, direction: 'object', status: 'active' }, { edgeId: 'e2', relationshipType: 'MEMBER_OF', counterparty: STRANGER, direction: 'subject', status: 'active' }],
      attestations: [{ uid: 'a1', valid: true }, { uid: 'a2', valid: true }, { uid: 'a3', valid: false }],
    } }), REQ, SVC);
    expect(read.relationship).toEqual({ relationshipType: 'RECOMMENDS', status: 'active', direction: 'object' });
    expect(read.validAttestations).toBe(2);
    expect(read.priorReceipts).toBeNull();
    expect(read.lines).toEqual([
      'RECOMMENDS from requester to provider (active)',
      '2 attestations marked valid in this source window',
      'projection freshness and prior receipts are unavailable',
    ]);
    // The whole point: no scalar over the candidate.
    expect(JSON.stringify(read)).not.toMatch(/score|rating|rank|weight/i);
  });

  it('an empty public projection describes its limits and leaves the offer eligible', async () => {
    const read = await trustGraphRead(fabric({ [STRANGER]: { relationships: [], attestations: [] } }), REQ, STRANGER);
    expect(read.relationship).toBeNull();
    expect(read.validAttestations).toBe(0);
    expect(read.lines).toEqual([
      'no matching relationship in this public projection',
      '0 attestations marked valid in this source window',
      'projection freshness and prior receipts are unavailable',
    ]);
  });

  it('an unreachable fabric says so and marks nothing against the provider', async () => {
    const read = await trustGraphRead(async () => null, REQ, SVC);
    expect(read.relationship).toBeNull();
    expect(read.validAttestations).toBe(0);
    expect(read.lines).toEqual(['the public trust fabric could not be read for this provider']);
  });

  it('an edge that is not to the requester is not counted as a relationship with them', async () => {
    const read = await trustGraphRead(fabric({ [SVC]: { relationships: [{ edgeId: 'e1', relationshipType: 'RECOMMENDS', counterparty: '0xsomeoneelse', direction: 'object', status: 'active' }], attestations: [] } }), REQ, SVC);
    expect(read.relationship).toBeNull();
  });
});

const hash = (pair: string) => `0x${pair.repeat(32)}`;
const projected = (fields: Record<string, unknown>) => async () =>
  Response.json({ ok: true, key: SVC, ...fields });
const outgoing = {
  edgeId: hash('01'), subject: SVC, object: REQ, counterparty: REQ, direction: 'subject',
  relationshipTypeId: RELATIONSHIP_TYPE.RECOMMENDS, relationshipType: 'RECOMMENDS', status: 'active',
};
const incoming = {
  edgeId: hash('02'), subject: REQ, object: SVC, counterparty: REQ, direction: 'object',
  relationshipTypeId: RELATIONSHIP_TYPE.CHARTERED_UNDER, relationshipType: null, status: 'confirmed',
};
const claim = {
  uid: hash('04'), credentialType: hash('05'), issuer: STRANGER, schemaId: hash('06'), issuedAt: 301, valid: true,
};

describe('trustGraphReadV2 — observed public evidence', () => {
  it('keeps every distinct pair edge, absolute roles, raw IDs, canonical type labels and the provider-relative direction', async () => {
    const read = await trustGraphReadV2(projected({
      relationships: [
        { ...outgoing, edgeId: hash('03'), status: 'revoked', relationshipTypeId: hash('af') },
        incoming, outgoing, outgoing, { ...outgoing, edgeId: hash('07'), status: 'proposed' },
        { ...outgoing, edgeId: hash('08'), object: STRANGER, counterparty: STRANGER },
      ],
      attestations: [],
    }), REQ, SVC);
    expect(read.source).toBe(`/trust?key=${SVC}`);
    expect(read.availability).toBe('available');
    expect(read.relationships).toHaveLength(4);
    expect(read.relationships[0]).toMatchObject({ edgeId: hash('03'), relationshipTypeId: hash('af'), relationshipType: null, status: 'revoked' });
    expect(read.relationships[1]).toMatchObject({ subject: REQ, object: SVC, direction: 'object', relationshipType: 'CHARTERED_UNDER', status: 'confirmed' });
    expect(read.relationships[2]).toMatchObject({ subject: SVC, object: REQ, direction: 'subject', relationshipType: 'RECOMMENDS', status: 'active' });
    expect(read.relationships[3]?.status).toBe('proposed');
    expect(asTrustGraphReadV1(read).relationship).toEqual({ relationshipType: 'CHARTERED_UNDER', status: 'confirmed', direction: 'object' });
    expect(asTrustGraphReadV1(read).lines).toEqual(read.lines);
  });

  it('separates read time from unknown projection freshness and counts marked UIDs only within the source window', async () => {
    const read = await trustGraphReadV2(projected({ relationships: [], attestations: [
      claim, claim, { ...claim, uid: hash('09'), valid: false, issuedAt: 0, issuer: '', schemaId: '' },
    ] }), REQ, SVC);
    expect(read.observedAt).toMatch(/^\d{4}-/);
    expect(read.coverage.relationships).toEqual({ scope: 'projected-pair', freshness: 'unknown', availability: 'available' });
    expect(read.coverage.attestations).toEqual({ scope: 'bounded-lookback', freshness: 'unknown', availability: 'available' });
    expect(read.coverage.priorReceipts).toBe('unavailable');
    expect(read.markedValidInWindow).toBe(1);
    expect(read.attestations).toHaveLength(2);
    expect(read.attestations[0]).toMatchObject({ issuedEpochBucket: 301, schemaId: claim.schemaId, markedValid: true, issuer: STRANGER });
    expect(read.attestations[1]).toMatchObject({ issuedEpochBucket: null, schemaId: null, issuer: null, markedValid: false });
    expect(JSON.stringify(read)).not.toMatch(/score|rating|rank|weight|verified|authority/i);
  });

  it('rejects mismatched roles and conflicting evidence without letting row order choose status', async () => {
    const read = await trustGraphReadV2(projected({
      relationships: [outgoing, { ...outgoing, status: 'revoked' }, outgoing, { ...incoming, direction: 'subject' }],
      attestations: [claim, { ...claim, valid: false }, { ...claim, uid: hash('08'), valid: 'false' }],
    }), REQ, SVC);
    expect(read.availability).toBe('partial');
    expect(read.relationships).toEqual([]);
    expect(read.attestations).toEqual([]);
    expect(read.markedValidInWindow).toBeNull();
    expect(asTrustGraphReadV1(read).relationship).toBeNull();
  });

  it('rejects missing source IDs on keyed Town responses', async () => {
    const read = await trustGraphReadV2(projected({
      relationships: [{ ...outgoing, edgeId: 'missing' }, { ...incoming, relationshipTypeId: undefined }],
      attestations: [{ ...claim, uid: 'missing' }],
    }), REQ, SVC);
    expect(read.availability).toBe('partial');
    expect(read.relationships).toEqual([]);
    expect(read.markedValidInWindow).toBeNull();
  });

  it('preserves readable facets while distinguishing missing or malformed facets from an empty window', async () => {
    const read = await trustGraphReadV2(projected({ relationships: [outgoing], attestations: {} }), REQ, SVC);
    expect(read.availability).toBe('partial');
    expect(read.relationships[0]?.edgeId).toBe(outgoing.edgeId);
    expect(read.coverage.attestations.availability).toBe('unavailable');
    expect(read.markedValidInWindow).toBeNull();
    const empty = await trustGraphReadV2(projected({ attestations: [] }), REQ, SVC);
    expect(empty.coverage.relationships.availability).toBe('unavailable');
    expect(empty.markedValidInWindow).toBe(0);
  });

  it('never reports zero observations when the public response is unreadable or belongs to someone else', async () => {
    for (const fetch of [
      async () => null, async () => { throw new Error('offline'); }, async () => new Response('{'),
      projected({ ok: false, relationships: [], attestations: [] }),
      projected({ key: STRANGER, relationships: [incoming], attestations: [claim] }),
    ]) {
      const read = await trustGraphReadV2(fetch, REQ, SVC);
      expect(read.availability).toBe('unavailable');
      expect(read.observedAt).toBeNull();
      expect(read.markedValidInWindow).toBeNull();
      expect(read.relationships).toEqual([]);
    }
  });
});
