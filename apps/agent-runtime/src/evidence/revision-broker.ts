// THE ESTATE'S REVISION EVIDENCE BROKER, the decision (Ring 0 spec 465 §6.2.3: "the evidence signature stays off
// Cloudflare"). revision-server.ts is its listener on the operator's machine. Pure over its ports; no Node module.
//
// WHY IT EXISTS. The key service signs an estate's status REVISION (`ES256_STATUS_REVISION_SHA256`) only with an
// evidence token under its `[revision_evidence]` verifier, and that verifier is one key for the whole service. The key
// service checks that the token names the caller's tenant, the key, the publication key id, the sequence and the
// digest it is about to sign. It keeps no sequence and no single-use ledger: whoever holds the evidence key can have
// any estate's revision key sign any well-formed revision. So the evidence key is held here, by the operator, and an
// estate's Worker can only ASK. This broker answers for one estate, from its own pins, after its own reading of the
// chain.
//
// WHAT IT CHECKS before it signs evidence for one revision digest
//   1. the caller's token (the listener), and the request's exact shape;
//   2. the revision's signing input, byte for byte: the pinned publication key id, this estate's issuer, the revision
//      address and the three list addresses at the pinned Home origin, canonical encoding, a lifetime of at most 48
//      hours that started within the last ten minutes;
//   3. the head the Worker says it is publishing: this issuer's, with the revision's sequence, and its commitment is
//      what the town's profile resolver holds for the issuer ON CHAIN at a head the town's finality service verified,
//      read by block hash;
//   4. its own ledger: the sequence never goes down, and at one sequence the issue time never goes back;
//   5. its own rate: at most `maxPerHour` evidence tokens.
// It then writes the claims itself. Nothing in the request chooses the tenant, the key, the audience, the purpose or
// the lifetime.
//
// WHAT IT DOES NOT CHECK, because it cannot read the issuer's vault: that the three lists carry the right bits. The
// lists are signed by the issuer's own list keys, and the key service parses each one before signing. A reader holds
// a revision to the chain by its sequence; this broker makes sure a revision can only be signed for the sequence the
// chain carries.
import { credentialDigestOf, jcsCanonicalize } from '@agenticprimitives/verifiable-credentials';
import { statusListUrl } from '@ap-home/shared/estate-issuer-names';

type Hex32 = `0x${string}`;
const PURPOSE = 'ES256_STATUS_REVISION_SHA256';
const MAX_VALIDITY_S = 48 * 3600;
/** A revision is signed when it is built. One whose lifetime started longer ago than this is a replay. */
const MAX_AGE_S = 600;
/** The key service allows no clock leeway on `iat`. The token is dated this far back and still lives 45 seconds. */
const BACKDATE_S = 15;
const LIFETIME_S = 60;

const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const addr = (v: unknown): v is `0x${string}` => typeof v === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const keys = (v: unknown, want: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === want;

/** The broker's pins for ONE estate (`/etc/ap-estate-revision/<estate>/broker.json`). All public. */
export interface RevisionBrokerPins {
  estate: string;
  /** The issuer: the estate's Connect agent, `eip155:<chain>:<address>`. */
  issuer: string;
  homeOrigin: string;
  /** The issuer's two facet key ids, JOSE then SD-JWT: the lists a revision may name. */
  lists: readonly [string, string];
  /** The estate's tenant in the key service, the revision key there and its publication key id. */
  tenantId: string;
  keyId: string;
  publicationKeyId: string;
  /** The key service's `[revision_evidence]` issuer and audience. */
  evidence: { issuer: string; audience: string };
  /** The town chain's status profile. */
  chainId: number;
  townEpoch: string;
  resolver: `0x${string}`;
  predicate: Hex32;
  maxPerHour: number;
}
const PIN_KEYS = 'chainId,estate,evidence,homeOrigin,issuer,keyId,lists,maxPerHour,predicate,publicationKeyId,resolver,tenantId,townEpoch';

export function revisionBrokerPins(value: unknown): RevisionBrokerPins {
  const p = value as RevisionBrokerPins;
  const bad = (): never => { throw Error('revision_broker_not_configured'); };
  if (!keys(p, PIN_KEYS) || !keys(p.evidence, 'audience,issuer')) return bad();
  let origin = '';
  try { origin = new URL(p.homeOrigin).origin; } catch { return bad(); }
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(p.estate) || !Number.isSafeInteger(p.chainId) || p.chainId < 1 ||
      typeof p.issuer !== 'string' || !p.issuer.startsWith('eip155:' + p.chainId + ':') || !addr(p.issuer.slice(('eip155:' + p.chainId + ':').length)) ||
      origin !== p.homeOrigin || !p.homeOrigin.startsWith('https://') ||
      !Array.isArray(p.lists) || p.lists.length !== 2 || p.lists[0] === p.lists[1] || p.lists.some((k) => typeof k !== 'string' || !/^issuer-key:[A-Za-z0-9_.:-]{1,190}$/.test(k)) ||
      typeof p.tenantId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(p.tenantId) || !uuid(p.keyId) ||
      typeof p.publicationKeyId !== 'string' || !/^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(p.publicationKeyId) ||
      typeof p.evidence.issuer !== 'string' || !p.evidence.issuer.startsWith('https://') || typeof p.evidence.audience !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(p.evidence.audience) ||
      typeof p.townEpoch !== 'string' || !p.townEpoch || p.townEpoch.length > 128 || !addr(p.resolver) || !hash(p.predicate) ||
      !Number.isSafeInteger(p.maxPerHour) || p.maxPerHour < 1 || p.maxPerHour > 60) return bad();
  return p;
}

export interface RevisionHead { type: 'CredentialStatusHeadV1'; issuer: string; sequence: number; count: number; inventoryDigest: Hex32 }
export interface RevisionEvidenceRequest { estate: string; signingInput: string; head: RevisionHead }

/** The commitment the issuer's agent wrote for a head (apps/vault/src/issuer-publication-journal.ts `statusCommitmentCall`). */
export function revisionCommitment(pins: Pick<RevisionBrokerPins, 'resolver' | 'predicate'>, head: RevisionHead): Hex32 {
  const { type, issuer, sequence, count, inventoryDigest } = head;
  return credentialDigestOf({ type: 'IssuerPublicationCommitmentV1', resolver: pins.resolver, predicate: pins.predicate,
    head: { type, issuer, sequence, count, inventoryDigest } }) as Hex32;
}

const decode = (segment: string): unknown => {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
  const value: unknown = JSON.parse(text);
  // Canonical or refused: one revision has one encoding, so one digest.
  if (jcsCanonicalize(value) !== text) throw Error('not canonical');
  return value;
};

/**
 * THE PURE CHECK of one request against the pins and the clock. Returns the revision's sequence and issue time, or
 * throws `revision_refused`. It reads nothing: the chain and the ledger are the caller's next two steps.
 */
export function checkRevisionRequest(pins: RevisionBrokerPins, request: unknown, nowSeconds: number): { sequence: number; issuedAt: number; expiresAt: number; head: RevisionHead } {
  const refuse = (): never => { throw Error('revision_refused'); };
  const r = request as RevisionEvidenceRequest;
  if (!keys(r, 'estate,head,signingInput') || r.estate !== pins.estate || typeof r.signingInput !== 'string' || r.signingInput.length > 8192 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(r.signingInput) || !keys(r.head, 'count,inventoryDigest,issuer,sequence,type')) return refuse();
  const head = r.head;
  if (head.type !== 'CredentialStatusHeadV1' || head.issuer !== pins.issuer || !Number.isSafeInteger(head.sequence) || head.sequence < 1 ||
      !Number.isSafeInteger(head.count) || head.count < 0 || !hash(head.inventoryDigest)) return refuse();
  let header: Record<string, unknown>, claims: Record<string, unknown>;
  try {
    const [h, c] = r.signingInput.split('.') as [string, string];
    header = decode(h) as Record<string, unknown>;
    claims = decode(c) as Record<string, unknown>;
  } catch { return refuse(); }
  if (!keys(header, 'alg,kid,typ') || header['alg'] !== 'ES256' || header['typ'] !== 'ap-status-revision+jwt' || header['kid'] !== pins.publicationKeyId ||
      !keys(claims, 'exp,iat,iss,lists,sequence,sub')) return refuse();
  const { iss, sub, sequence, iat, exp, lists } = claims as { iss: unknown; sub: unknown; sequence: unknown; iat: unknown; exp: unknown; lists: Record<string, { url?: unknown; sha256?: unknown }> };
  if (iss !== pins.issuer || sub !== pins.homeOrigin + '/status/revision' || sequence !== head.sequence ||
      !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || !Number.isSafeInteger(nowSeconds) ||
      (iat as number) > nowSeconds || nowSeconds - (iat as number) > MAX_AGE_S || (exp as number) <= nowSeconds || (exp as number) - (iat as number) > MAX_VALIDITY_S ||
      !keys(lists, 'revocation,suspension,token')) return refuse();
  const [jose, sdJwt] = pins.lists;
  const want = { revocation: statusListUrl(pins.homeOrigin, jose, 'revocation'), suspension: statusListUrl(pins.homeOrigin, jose, 'suspension'), token: statusListUrl(pins.homeOrigin, sdJwt, 'token') };
  for (const purpose of ['revocation', 'suspension', 'token'] as const) {
    const list = lists[purpose];
    if (!keys(list, 'sha256,url') || list!.url !== want[purpose] || typeof list!.sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(list!.sha256)) return refuse();
  }
  return { sequence: head.sequence, issuedAt: iat as number, expiresAt: exp as number, head };
}

export interface RevisionBrokerPorts {
  now(): number;
  /** The resolver's value for the issuer under the pinned predicate, at a head the town's finality service verified,
   *  read by block hash (@ap-home/shared/verified-chain `readAtHead`). Throws when no verified head can be had. */
  readCommitment(): Promise<Hex32>;
  /** Durable, local. `advance` records the revision in one transaction and answers false when the sequence would go
   *  down, the issue time would go back at one sequence, or `maxPerHour` is spent. */
  ledger: { advance(entry: { sequence: number; issuedAt: number; digest: string; at: number; maxPerHour: number }): boolean };
  /** The operator's evidence key. It never leaves its key vault. */
  signer: { alg: 'ES256'; kid: string; sign(message: Uint8Array): Promise<Uint8Array> };
}

const b64u = (bytes: Uint8Array) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const utf8 = (s: string) => new TextEncoder().encode(s);

export function createRevisionBroker(pinned: RevisionBrokerPins, ports: RevisionBrokerPorts) {
  const pins = revisionBrokerPins(pinned);
  if (ports.signer.alg !== 'ES256' || !/^[\w-]{43}$/.test(ports.signer.kid)) throw Error('revision_broker_not_configured');
  /** Evidence for exactly this revision, or one fixed refusal. */
  return async function evidence(request: unknown): Promise<{ evidenceToken: string }> {
    const now = Math.floor(ports.now() / 1000);
    const checked = checkRevisionRequest(pins, request, now);
    // The chain, read by this process: the head's commitment is what the resolver holds at a verified head.
    let onChain: Hex32;
    try { onChain = await ports.readCommitment(); } catch { throw Error('revision_unavailable'); }
    if (onChain !== revisionCommitment(pins, checked.head)) throw Error('revision_refused');
    const digest = '0x' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', utf8((request as RevisionEvidenceRequest).signingInput)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    // Recorded before the signature: a crash after this line costs one retry, never an unrecorded token.
    if (!ports.ledger.advance({ sequence: checked.sequence, issuedAt: checked.issuedAt, digest, at: now, maxPerHour: pins.maxPerHour })) throw Error('revision_refused');
    const iat = now - BACKDATE_S;
    const body = { iss: pins.evidence.issuer, aud: pins.evidence.audience, sub: pins.issuer, iat, exp: iat + LIFETIME_S, tenant_id: pins.tenantId, key_id: pins.keyId,
      publication_key_id: pins.publicationKeyId, status_sequence: String(checked.sequence), signing_purpose: PURPOSE, digest };
    const input = b64u(utf8(JSON.stringify({ alg: 'ES256', kid: ports.signer.kid, typ: 'JWT' }))) + '.' + b64u(utf8(JSON.stringify(body)));
    let signature: Uint8Array;
    try { signature = await ports.signer.sign(utf8(input)); } catch { throw Error('revision_unavailable'); }
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw Error('revision_unavailable');
    return { evidenceToken: input + '.' + b64u(signature) };
  };
}

/** The ledger's rule, pure, for the listener's SQLite table and for tests. `rows` are this estate's kept revisions. */
export function ledgerAllows(last: { sequence: number; issuedAt: number } | null, recentCount: number, entry: { sequence: number; issuedAt: number; maxPerHour: number }): boolean {
  if (recentCount >= entry.maxPerHour) return false;
  return !last || entry.sequence > last.sequence || (entry.sequence === last.sequence && entry.issuedAt >= last.issuedAt);
}

// ── the Worker's side ─────────────────────────────────────────────────────────────────────────────────────

/** The route the listener serves and the Worker's client calls. */
export const REVISION_EVIDENCE_PATH = '/v1/estate-revision-evidence';

/**
 * The estate Worker's client. `service` is a private binding to the operator's listener (a Workers VPC service over
 * the operator's tunnel): no public address. The token goes in `x-ap-authorization`, because the tunnel owns
 * `authorization`.
 */
export function revisionEvidenceClient(service: { fetch(input: string, init?: RequestInit): Promise<Response> } | undefined, token: string | undefined, estate: string) {
  return async function evidence(input: { signingInput: string; head: RevisionHead }): Promise<string> {
    if (!service || typeof token !== 'string' || !/^[\w-]{43,128}$/.test(token)) throw Error('revision_evidence_not_bound');
    let answer: Response;
    try {
      answer = await service.fetch('https://revision-evidence.internal' + REVISION_EVIDENCE_PATH, { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + token },
        body: JSON.stringify({ estate, signingInput: input.signingInput, head: input.head }), signal: AbortSignal.timeout(15_000) });
    } catch { throw Error('revision_evidence_unavailable'); }
    if (answer.status !== 200) throw Error(answer.status === 403 ? 'revision_evidence_refused' : 'revision_evidence_unavailable');
    const body = await answer.json().catch(() => null) as { evidenceToken?: unknown } | null;
    if (!keys(body, 'evidenceToken') || typeof body!.evidenceToken !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(body!.evidenceToken) || body!.evidenceToken.length > 4096)
      throw Error('revision_evidence_unavailable');
    return body!.evidenceToken;
  };
}
