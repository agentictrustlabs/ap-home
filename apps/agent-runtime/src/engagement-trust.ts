// Public discovery evidence beside an offer (spec 384 W4). The projection supplies
// descriptive facts only. It cannot grant authority, disclosure or a social hop.
import { RELATIONSHIP_TYPE } from '@agenticprimitives/agent-relationships';
import type { DiscoveryFetch } from '@agenticprimitives/context';
import type { Address, Hex } from 'viem';

type Availability = 'available' | 'partial' | 'unavailable';
type Direction = 'subject' | 'object';
interface Coverage {
  /** Availability of this response facet only. Even a successful read may return an older projection. */
  availability: Availability;
  freshness: 'unknown';
  scope: 'projected-pair' | 'bounded-lookback';
}

export interface PublicRelationship {
  edgeId: string;
  relationshipType: string | null;
  relationshipTypeId: Hex | null;
  subject: Address;
  object: Address;
  /** Which endpoint the PROVIDER occupies. */
  direction: Direction;
  status: 'proposed' | 'confirmed' | 'active' | 'revoked';
}

export interface PublicAttestation {
  uid: string;
  credentialType: string | null;
  issuer: Address | null;
  schemaId: Hex | null;
  issuedEpochBucket: number | null;
  /** The discovery index's revocation flag. This does not verify scope, truth or expiry. */
  markedValid: boolean;
}

export interface TrustGraphReadV2 {
  type: 'ap.trust-graph-read.v2';
  requester: Address;
  provider: Address;
  /** Resolve evidence by edgeId or uid in this provider's public response. */
  source: string;
  /** Local time of response observation. Town does not supply a projection time or block. */
  observedAt: string | null;
  availability: Availability;
  coverage: {
    relationships: Coverage;
    attestations: Coverage;
    priorReceipts: 'unavailable';
  };
  relationships: PublicRelationship[];
  attestations: PublicAttestation[];
  /** Counts only unique UIDs marked valid among the observed rows. Null on missing or conflicting data. */
  markedValidInWindow: number | null;
  priorReceipts: null;
  lines: string[];
}

const labels = new Map(Object.entries(RELATIONSHIP_TYPE).map(([label, id]) => [id.toLowerCase(), label]));
type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
const address = (v: unknown): v is Address => typeof v === 'string' && /^0x[a-f\d]{40}$/i.test(v);
const bytes32 = (v: unknown): v is Hex => typeof v === 'string' && /^0x[a-f\d]{64}$/i.test(v);

function relationship(row: Row, provider: Address, unkeyed: boolean): PublicRelationship | null {
  const { edgeId, direction, counterparty, relationshipTypeId } = row;
  const status = typeof row.status === 'string' ? row.status.toLowerCase() : '';
  if (typeof edgeId !== 'string' || !edgeId || !address(counterparty) ||
      (direction !== 'subject' && direction !== 'object') ||
      (status !== 'proposed' && status !== 'confirmed' && status !== 'active' && status !== 'revoked')) return null;
  const subject = direction === 'subject' ? provider : counterparty;
  const object = direction === 'object' ? provider : counterparty;
  // Earlier discovery responses supplied only the provider-relative direction and label.
  const legacy = unkeyed && row.subject === undefined && row.object === undefined && relationshipTypeId === undefined;
  if (!legacy && (!bytes32(edgeId) || !address(row.subject) || !address(row.object) || !bytes32(relationshipTypeId) ||
      row.subject.toLowerCase() !== subject.toLowerCase() || row.object.toLowerCase() !== object.toLowerCase())) return null;
  const id = bytes32(relationshipTypeId) ? relationshipTypeId.toLowerCase() as Hex : null;
  const label = id ? labels.get(id) : typeof row.relationshipType === 'string' && Object.hasOwn(RELATIONSHIP_TYPE, row.relationshipType)
    ? row.relationshipType : null;
  return {
    edgeId: edgeId.toLowerCase(), relationshipType: label ?? null, relationshipTypeId: id, direction, status,
    subject: subject.toLowerCase() as Address, object: object.toLowerCase() as Address,
  };
}

function attestation(row: Row, unkeyed: boolean): PublicAttestation | null {
  const { uid, valid, issuer, schemaId, issuedAt, credentialType } = row;
  if (typeof uid !== 'string' || !uid || typeof valid !== 'boolean' ||
      (!unkeyed && (!bytes32(uid) || !bytes32(credentialType))) ||
      (issuer !== undefined && issuer !== '' && !address(issuer)) ||
      (schemaId !== undefined && schemaId !== '' && !bytes32(schemaId)) ||
      (issuedAt !== undefined && (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt < 0)) ||
      (credentialType !== undefined && typeof credentialType !== 'string')) return null;
  return {
    uid: uid.toLowerCase(), markedValid: valid, credentialType: credentialType || null,
    issuer: issuer ? issuer.toLowerCase() as Address : null, schemaId: schemaId ? schemaId.toLowerCase() as Hex : null,
    issuedEpochBucket: issuedAt || null,
  };
}

// A conflicting observation for the same source ID cannot be resolved by response order.
function facet<T>(rows: unknown, parse: (row: Row) => T | null, id: (value: T) => string) {
  const byId = new Map<string, T | null>();
  let availability: Availability = Array.isArray(rows) ? 'available' : 'unavailable';
  if (Array.isArray(rows)) for (const row of rows) {
    const value = isRow(row) ? parse(row) : null;
    if (!value) { availability = 'partial'; continue; }
    const key = id(value);
    if (!byId.has(key)) byId.set(key, value);
    else if (JSON.stringify(byId.get(key)) !== JSON.stringify(value)) {
      availability = 'partial';
      byId.set(key, null);
    }
  }
  return { availability, values: [...byId.values()].filter((v): v is T => v !== null) };
}

export async function trustGraphReadV2(fetchDiscovery: DiscoveryFetch, requester: Address, provider: Address): Promise<TrustGraphReadV2> {
  const source = `/trust?key=${encodeURIComponent(provider)}`;
  let body: Row | null = null;
  try {
    const res = await fetchDiscovery(source);
    const json: unknown = res?.ok ? await res.json() : null;
    if (isRow(json) && json.ok === true && (json.key === undefined ||
      (address(json.key) && json.key.toLowerCase() === provider.toLowerCase()))) body = json;
  } catch { /* An unavailable read must not fail the offer. */ }
  const observedAt = body ? new Date().toISOString() : null;
  const unkeyed = body?.key === undefined;
  const edges = facet(body?.relationships, row => relationship(row, provider, unkeyed), edge => edge.edgeId);
  const claims = facet(body?.attestations, row => attestation(row, unkeyed), claim => claim.uid);
  const relationships = edges.values.filter(edge => (edge.direction === 'subject' ? edge.object : edge.subject) === requester.toLowerCase());
  const markedValidInWindow = claims.availability === 'available' ? claims.values.filter(a => a.markedValid).length : null;
  const availability = edges.availability === claims.availability ? edges.availability : 'partial';
  const lines = relationships.map(edge => {
    const direction = edge.direction === 'subject' ? 'provider to requester' : 'requester to provider';
    return `${edge.relationshipType ?? 'unlabeled relationship'} from ${direction} (${edge.status})`;
  });
  if (availability === 'unavailable') lines.push('the public trust fabric could not be read for this provider');
  else {
    if (edges.availability !== 'available') lines.push('relationship information is incomplete');
    else if (!relationships.length) lines.push('no matching relationship in this public projection');
    lines.push(markedValidInWindow === null ? 'attestation count unavailable' :
      `${markedValidInWindow} attestation${markedValidInWindow === 1 ? '' : 's'} marked valid in this source window`);
    lines.push('projection freshness and prior receipts are unavailable');
  }
  return {
    type: 'ap.trust-graph-read.v2', requester, provider, source, observedAt, availability,
    coverage: {
      relationships: { availability: edges.availability, freshness: 'unknown', scope: 'projected-pair' },
      attestations: { availability: claims.availability, freshness: 'unknown', scope: 'bounded-lookback' },
      priorReceipts: 'unavailable',
    },
    relationships, attestations: claims.values, markedValidInWindow, priorReceipts: null, lines,
  };
}

export interface TrustGraphReadV1 {
  type: 'ap.trust-graph-read.v1';
  requester: Address;
  provider: Address;
  relationship: { relationshipType: string | null; status: string; direction: Direction } | null;
  /** Legacy numeric fallback. New consumers must use V2 coverage. */
  validAttestations: number;
  priorReceipts: number | null;
  lines: string[];
}

/** Preserve the existing offer rule's first active/confirmed edge. The display still shows all facts. */
export function asTrustGraphReadV1(read: TrustGraphReadV2): TrustGraphReadV1 {
  const edge = read.relationships.find(r => r.status === 'active' || r.status === 'confirmed');
  return {
    type: 'ap.trust-graph-read.v1', requester: read.requester, provider: read.provider,
    relationship: edge ? { relationshipType: edge.relationshipType, status: edge.status, direction: edge.direction } : null,
    validAttestations: read.markedValidInWindow ?? 0, priorReceipts: null, lines: read.lines,
  };
}

export async function trustGraphRead(fetchDiscovery: DiscoveryFetch, requester: Address, provider: Address): Promise<TrustGraphReadV1> {
  return asTrustGraphReadV1(await trustGraphReadV2(fetchDiscovery, requester, provider));
}
