// THE ESTATE STATION'S PUBLICATION HALF, the decision (Ring 0 spec 465 §6.2.3: "the evidence signature stays off
// Cloudflare"; and neither status signature can be made from Cloudflare at all). estate-publication-server.ts is its
// listener on the operator's host, beside the station's authority (estate-server.ts, port 8791). Pure over its
// ports; no Node module.
//
// WHY IT EXISTS. The estate's list keys and its revision key are in the estate's own tenant on the ISOLATED
// key-service listener, which is reached only from the operator's host with a 30-second token from the estate's
// workload exchange. The shared key service the estate's Workers call signs neither purpose. So the vault Worker
// builds the unsigned material on its clock and asks this process, once per publication, for four signatures:
//
//   the three lists   `ES256_STATUS_SHA256`, roles `bitstring` (revocation, suspension) and `token`. The key service
//                     parses each list itself and refuses an evidence token for this purpose.
//   the revision      `ES256_STATUS_REVISION_SHA256`, role `publication`, under an evidence token this process signs
//                     with the operator's managed key.
//
// THE REVISION IS BUILT HERE. A revision binds the SHA-256 of each SIGNED list, so its bytes do not exist until the
// lists are signed. The request therefore carries the three list signing inputs and the head; this process builds the
// revision's signing input with Core's own serialization from its pins, the head's sequence, the lists it just had
// signed and the lifetime the token list states. The caller rebuilds the same bytes and verifies the signature.
//
// WHAT IT CHECKS
//   1. the caller's token (the listener), and the request's exact shape;
//   2. the head: this issuer's, and its commitment is what the town's profile resolver holds for the issuer ON CHAIN
//      at a head the town's finality service verified, read by block hash;
//   3. each list's signing input, as far as the pins reach: the facet's key id, the list's own address at the pinned
//      Home origin, its purpose, and a lifetime of at most 48 hours that started within the last ten minutes;
//   4. its own rate: at most `maxPerHour` publications asked for;
//   5. each list signature against the pinned facet key, before the revision is built;
//   6. the revision's signing input, byte for byte, exactly as before (`checkRevisionRequest`): the pinned
//      publication key id, this estate's issuer, the revision address and the three list addresses, canonical
//      encoding, the lifetime;
//   7. its own ledger: the sequence never goes down, and at one sequence the issue time never goes back;
//   8. the revision signature against the pinned revision key.
// It writes the evidence claims itself. Nothing in the request chooses the tenant, a key, a role, the audience, the
// purpose or a lifetime beyond what the lists state.
//
// WHAT IT DOES NOT CHECK, because it cannot read the issuer's vault: that the three lists carry the right bits. The
// key service parses and bounds each list before signing it. A reader holds a revision to the chain by its sequence;
// this process makes sure a revision can only be signed for the sequence the chain carries.
//
// THE ACCREDITOR LISTS (`createAccreditorLists`) are a second, narrower route of the same process: one
// `ES256_STATUS_SHA256` signature over a status list of a configured accreditor account. No revision, no chain read.
import { ESTATE_SIGNER_ORIGIN, ESTATE_SIGNER_PATHS, estatePublicationPort } from '../issuer-publication-stations.js';
import { credentialDigestOf, issueStatusRevision, jcsCanonicalize } from '@agenticprimitives/verifiable-credentials';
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

/** The pins for ONE estate's publication (`pins` in the station's `publication.json`). All public. */
export interface RevisionBrokerPins {
  estate: string;
  /** The issuer: the estate's Connect agent, `eip155:<chain>:<address>`. */
  issuer: string;
  homeOrigin: string;
  /** The issuer's two facet key ids, JOSE then SD-JWT: the lists a revision may name. */
  lists: readonly [string, string];
  /** The estate's tenant on the isolated listener (`<estate>-issuer-v1`), the revision key there and its publication key id. */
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

/** A head of this issuer, by its shape. Whether the chain carries it is the caller's next step. */
function headOf(pins: Pick<RevisionBrokerPins, 'issuer'>, head: unknown): head is RevisionHead {
  const h = head as RevisionHead;
  return keys(h, 'count,inventoryDigest,issuer,sequence,type') && h.type === 'CredentialStatusHeadV1' && h.issuer === pins.issuer &&
    Number.isSafeInteger(h.sequence) && h.sequence >= 1 && Number.isSafeInteger(h.count) && h.count >= 0 && hash(h.inventoryDigest);
}

/**
 * THE PURE CHECK of one request against the pins and the clock. Returns the revision's sequence and issue time, or
 * throws `revision_refused`. It reads nothing: the chain and the ledger are the caller's next two steps.
 */
export function checkRevisionRequest(pins: RevisionBrokerPins, request: unknown, nowSeconds: number): { sequence: number; issuedAt: number; expiresAt: number; head: RevisionHead } {
  const refuse = (): never => { throw Error('revision_refused'); };
  const r = request as RevisionEvidenceRequest;
  if (!keys(r, 'estate,head,signingInput') || r.estate !== pins.estate || typeof r.signingInput !== 'string' || r.signingInput.length > 8192 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(r.signingInput)) return refuse();
  const head = r.head;
  if (!headOf(pins, head)) return refuse();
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
  /** The operator's managed evidence key. It never leaves its key vault. Exactly one of `signer` and `approve`. */
  signer?: { alg: 'ES256'; kid: string; sign(message: Uint8Array): Promise<Uint8Array> };
  /** The direct arrangement (estate-signer.ts): the approval is written by the key service's release signer, which
   *  names the tenant, the key and the issuer from its own row for this estate. This process still checks the
   *  request, reads the chain and advances its ledger first. Returns the approval token. */
  approve?(input: { sequence: number; digest: string }): Promise<string>;
}

const b64u = (bytes: Uint8Array) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const utf8 = (s: string) => new TextEncoder().encode(s);

export function createRevisionBroker(pinned: RevisionBrokerPins, ports: RevisionBrokerPorts) {
  const pins = revisionBrokerPins(pinned);
  const signer = ports.signer;
  // One source of approval, fixed at start. There is no second one to turn to.
  if (!!signer === !!ports.approve || (signer && (signer.alg !== 'ES256' || !/^[\w-]{43}$/.test(signer.kid)))) throw Error('revision_broker_not_configured');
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
    if (!signer) {
      let token: string;
      try { token = await ports.approve!({ sequence: checked.sequence, digest }); } catch { throw Error('revision_unavailable'); }
      if (typeof token !== 'string' || token.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/.test(token)) throw Error('revision_unavailable');
      return { evidenceToken: token };
    }
    const iat = now - BACKDATE_S;
    const body = { iss: pins.evidence.issuer, aud: pins.evidence.audience, sub: pins.issuer, iat, exp: iat + LIFETIME_S, tenant_id: pins.tenantId, key_id: pins.keyId,
      publication_key_id: pins.publicationKeyId, status_sequence: String(checked.sequence), signing_purpose: PURPOSE, digest };
    const input = b64u(utf8(JSON.stringify({ alg: 'ES256', kid: signer.kid, typ: 'JWT' }))) + '.' + b64u(utf8(JSON.stringify(body)));
    let signature: Uint8Array;
    try { signature = await signer.sign(utf8(input)); } catch { throw Error('revision_unavailable'); }
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw Error('revision_unavailable');
    return { evidenceToken: input + '.' + b64u(signature) };
  };
}

/** The ledger's rule, pure, for the listener's SQLite table and for tests. `rows` are this estate's kept revisions. */
export function ledgerAllows(last: { sequence: number; issuedAt: number } | null, recentCount: number, entry: { sequence: number; issuedAt: number; maxPerHour: number }): boolean {
  if (recentCount >= entry.maxPerHour) return false;
  return !last || entry.sequence > last.sequence || (entry.sequence === last.sequence && entry.issuedAt >= last.issuedAt);
}


// ── the whole publication: three list signatures, then the revision built here and signed under evidence ─────────

const LIST_PURPOSE = 'ES256_STATUS_SHA256';
const PURPOSES = ['revocation', 'suspension', 'token'] as const;
export type ListPurpose = (typeof PURPOSES)[number];
/** One list's signing input is at most this long. A full 131,072-entry list is far below it. */
const MAX_LIST_INPUT = 262_144;
const SIGNING_INPUT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
type PublicKey = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const point = (v: unknown): v is PublicKey => keys(v, 'crv,kty,x,y') && (v as PublicKey).kty === 'EC' && (v as PublicKey).crv === 'P-256' &&
  [(v as PublicKey).x, (v as PublicKey).y].every((c) => typeof c === 'string' && /^[\w-]{43}$/.test(c));
const keyRef = (v: unknown): v is string => typeof v === 'string' && /^[\w.:-]{1,200}$/.test(v);

/** The estate's three status keys on the isolated listener (`keys` in `publication.json`). All public. */
export interface EstatePublicationKeys {
  /** The JOSE facet's key, then the SD-JWT facet's: each one's id at the key service and its public key as the
   *  issuer's anchored facet document states it. */
  lists: readonly [{ akcsKeyId: string; publicKeyJwk: PublicKey }, { akcsKeyId: string; publicKeyJwk: PublicKey }];
  /** The revision key's public key. Its id at the key service is `pins.keyId`. */
  revision: { publicKeyJwk: PublicKey };
}
export function estatePublicationKeys(value: unknown, pins: Pick<RevisionBrokerPins, 'keyId'>): EstatePublicationKeys {
  const k = value as EstatePublicationKeys;
  if (!keys(k, 'lists,revision') || !Array.isArray(k.lists) || k.lists.length !== 2 || !keys(k.revision, 'publicKeyJwk') || !point(k.revision.publicKeyJwk) ||
      k.lists.some((l) => !keys(l, 'akcsKeyId,publicKeyJwk') || !keyRef(l.akcsKeyId) || !point(l.publicKeyJwk)) ||
      // Three keys, three ids: a list key never signs a revision and the revision key never signs a list.
      new Set([pins.keyId, k.lists[0].akcsKeyId, k.lists[1].akcsKeyId]).size !== 3 ||
      new Set([k.revision.publicKeyJwk.x, k.lists[0].publicKeyJwk.x, k.lists[1].publicKeyJwk.x]).size !== 3) throw Error('revision_broker_not_configured');
  return k;
}

export interface EstatePublicationRequest { estate: string; head: RevisionHead; lists: Record<ListPurpose, string> }
/** Four raw ES256 signatures (`r || s`, 64 bytes), base64url. Nothing else leaves the host. */
export interface EstatePublicationAnswer { lists: Record<ListPurpose, string>; revision: string }

export interface PublicationSignRequest {
  /** The station's workload role: its 30-second key-service token is minted for exactly this caller. */
  role: 'bitstring' | 'token' | 'publication';
  keyId: string;
  purpose: typeof LIST_PURPOSE | typeof PURPOSE;
  message: Uint8Array;
  /** Only with the revision purpose. The key service refuses evidence for a list. */
  evidence?: { audience: string; evidenceToken: string };
}
export interface EstatePublicationPorts extends Omit<RevisionBrokerPorts, 'ledger'> {
  ledger: RevisionBrokerPorts['ledger'] & {
    /** Durable, local. Records one request under `kind` and answers false when `maxPerHour` of that kind are spent. */
    attempt(kind: string, at: number, maxPerHour: number): boolean;
  };
  /** One signature at the isolated listener, in the estate's tenant (the listener: `createAkcsEs256Signer` with the
   *  role's workload token). Raw `r || s`. */
  sign(request: PublicationSignRequest): Promise<Uint8Array>;
}

const json = (segment: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('not an object');
  return value as Record<string, unknown>;
};
const unb64u = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function signedBy(jwk: PublicKey, message: Uint8Array, signature: unknown): Promise<boolean> {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Uint8Array.from(signature), Uint8Array.from(message));
}

/**
 * THE PURE CHECK of the three list signing inputs against the pins and the clock, as far as the pins reach. Returns
 * the lifetime the token list states (the revision's), or throws `publication_refused`. The key service parses each
 * list in full; Core's revision builder then holds the two bitstring lists to the same lifetime.
 */
export function checkListInputs(pins: RevisionBrokerPins, lists: unknown, nowSeconds: number): { issuedAt: number; expiresAt: number } {
  const refuse = (): never => { throw Error('publication_refused'); };
  const l = lists as Record<ListPurpose, string>;
  if (!keys(l, 'revocation,suspension,token') || !Number.isSafeInteger(nowSeconds)) return refuse();
  const [jose, sdJwt] = pins.lists;
  let window: { issuedAt: number; expiresAt: number } | undefined;
  for (const purpose of PURPOSES) {
    const input = l[purpose];
    if (typeof input !== 'string' || input.length > MAX_LIST_INPUT || !SIGNING_INPUT.test(input)) return refuse();
    let header: Record<string, unknown>, body: Record<string, unknown>;
    try { const [h, c] = input.split('.') as [string, string]; header = json(h); body = json(c); } catch { return refuse(); }
    if (!keys(header, 'alg,kid,typ') || header['alg'] !== 'ES256' || typeof header['kid'] !== 'string') return refuse();
    if (purpose === 'token') {
      const { sub, iat, exp } = body as { sub: unknown; iat: unknown; exp: unknown };
      if (header['typ'] !== 'statuslist+jwt' || header['kid'] !== sdJwt || sub !== statusListUrl(pins.homeOrigin, sdJwt, 'token') ||
          !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || (iat as number) > nowSeconds || nowSeconds - (iat as number) > MAX_AGE_S ||
          (exp as number) <= nowSeconds || (exp as number) - (iat as number) > MAX_VALIDITY_S) return refuse();
      window = { issuedAt: iat as number, expiresAt: exp as number };
    } else {
      const kid = header['kid'].split('#');
      const subject = body['credentialSubject'] as { statusPurpose?: unknown } | undefined;
      if (header['typ'] !== 'vc+jwt' || kid.length !== 2 || kid[1] !== jose || body['id'] !== statusListUrl(pins.homeOrigin, jose, purpose) ||
          !subject || typeof subject !== 'object' || subject.statusPurpose !== purpose) return refuse();
    }
  }
  return window ?? refuse();
}

/** The route the listener serves and the vault's client calls. */
export const ESTATE_PUBLICATION_PATH = '/v1/estate-publication/publish';

/**
 * One publication. `publish(request)` returns the four signatures, or throws `publication_refused` (this request is
 * never signed), `publication_limit` (this hour's publications are spent) or `publication_unavailable` (the chain, the managed key or the key service could not be had: ask
 * again on the next tick).
 */
export function createEstatePublication(pinned: RevisionBrokerPins, keyed: EstatePublicationKeys, ports: EstatePublicationPorts) {
  const pins = revisionBrokerPins(pinned), key = estatePublicationKeys(keyed, pins);
  const evidence = createRevisionBroker(pins, ports);
  const refuse = (): never => { throw Error('publication_refused'); };
  const away = (): never => { throw Error('publication_unavailable'); };
  const ask = async (request: PublicationSignRequest, jwk: PublicKey): Promise<Uint8Array> => {
    let signature: Uint8Array;
    try { signature = await ports.sign(request); } catch { return away(); }
    // The answer is the pinned key's signature over exactly these bytes, or it is not used.
    if (!await signedBy(jwk, request.message, signature)) return refuse();
    return signature;
  };
  return async function publish(request: unknown): Promise<EstatePublicationAnswer> {
    const now = Math.floor(ports.now() / 1000);
    const r = request as EstatePublicationRequest;
    if (!keys(r, 'estate,head,lists') || r.estate !== pins.estate || !headOf(pins, r.head)) return refuse();
    const head = r.head;
    const { issuedAt, expiresAt } = checkListInputs(pins, r.lists, now);
    // The chain, read by this process, before anything is signed: the head's commitment is what the resolver holds.
    let onChain: Hex32;
    try { onChain = await ports.readCommitment(); } catch { return away(); }
    if (onChain !== revisionCommitment(pins, head)) return refuse();
    // Said by its own word: a revocation that waits for this must be seen to wait for it.
    if (!ports.ledger.attempt('publication', now, pins.maxPerHour)) throw Error('publication_limit');
    const [jose, sdJwt] = pins.lists;
    const signatures = {} as Record<ListPurpose, string>, signed = {} as Record<ListPurpose, { url: string; body: string }>;
    for (const purpose of PURPOSES) {
      const which = purpose === 'token' ? 1 : 0;
      const signature = await ask({ role: purpose === 'token' ? 'token' : 'bitstring', keyId: key.lists[which].akcsKeyId, purpose: LIST_PURPOSE, message: utf8(r.lists[purpose]) }, key.lists[which].publicKeyJwk);
      signatures[purpose] = b64u(signature);
      signed[purpose] = { url: statusListUrl(pins.homeOrigin, which ? sdJwt : jose, purpose), body: r.lists[purpose] + '.' + signatures[purpose] };
    }
    // The revision: Core's own serialization over the pins, the head's sequence and the lists just signed. Its bytes
    // then pass the same check, chain read and ledger as any revision before evidence is signed for them.
    let failure: unknown, revision: Uint8Array | undefined;
    try {
      await issueStatusRevision({ issuer: pins.issuer, url: pins.homeOrigin + '/status/revision', sequence: head.sequence, issuedAt, expiresAt, keyId: pins.publicationKeyId, lists: signed,
        signer: { alg: 'ES256', async sign(message: Uint8Array) {
          try {
            const { evidenceToken } = await evidence({ estate: pins.estate, signingInput: new TextDecoder().decode(message), head });
            return revision = await ask({ role: 'publication', keyId: pins.keyId, purpose: PURPOSE, message, evidence: { audience: pins.publicationKeyId, evidenceToken } }, key.revision.publicKeyJwk);
          } catch (e) { failure = e; throw e; }
        } } });
    } catch (e) {
      const said = (failure ?? e) instanceof Error ? ((failure ?? e) as Error).message : '';
      return said === 'revision_unavailable' || said === 'publication_unavailable' ? away() : refuse();
    }
    if (!revision) return refuse();
    return { lists: signatures, revision: b64u(revision) };
  };
}

// ── the accreditor lists ──────────────────────────────────────────────────────────────────────────────────

/** One accreditor's status list key. `role` is the workload role its key-service token is minted for. */
export interface AccreditorEntry { account: string; keyId: string; role: string }
/** `accreditors` in `publication.json`. `tenant` is the accreditors' tenant on the isolated listener. */
export interface AccreditorListsConfig { tenant: string; maxPerHour: number; entries: AccreditorEntry[] }
const ACCOUNT = /^eip155:[1-9][0-9]{0,18}:0x(?!0{40}$)[0-9a-f]{40}$/;

/** Parse the configuration. `tenant` absent: `<estate>-accreditors-v1`. Every name comes from the file. */
export function accreditorListsConfig(value: unknown, estate: string): AccreditorListsConfig {
  const c = value as Partial<AccreditorListsConfig>;
  const bad = (): never => { throw Error('revision_broker_not_configured'); };
  if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.keys(c).every((k) => ['entries', 'maxPerHour', 'tenant'].includes(k)) ||
      !/^[a-z][a-z0-9-]{1,30}$/.test(estate)) return bad();
  const tenant = c.tenant ?? estate + '-accreditors-v1';
  if (typeof tenant !== 'string' || !/^[a-z][a-z0-9-]{1,62}$/.test(tenant) || !Number.isSafeInteger(c.maxPerHour) || c.maxPerHour! < 1 || c.maxPerHour! > 60 ||
      !Array.isArray(c.entries) || c.entries.length < 1 || c.entries.length > 16 ||
      c.entries.some((e) => !keys(e, 'account,keyId,role') || !ACCOUNT.test(e.account) || !keyRef(e.keyId) || typeof e.role !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(e.role)) ||
      // One account, one key.
      new Set(c.entries.map((e) => e.account)).size !== c.entries.length || new Set(c.entries.map((e) => e.keyId)).size !== c.entries.length) return bad();
  return { tenant, maxPerHour: c.maxPerHour!, entries: c.entries.map(({ account, keyId, role }) => ({ account, keyId, role })) };
}

export interface AccreditorListRequest { account: string; keyId: string; signingInput: string }
export interface AccreditorListsPorts {
  now(): number;
  ledger: Pick<EstatePublicationPorts['ledger'], 'attempt'>;
  /** One `ES256_STATUS_SHA256` signature at the isolated listener, in the configured tenant, with the entry's role. */
  sign(request: { tenant: string; role: string; keyId: string; message: Uint8Array }): Promise<Uint8Array>;
}
export const ACCREDITOR_LIST_PATH = '/v1/estate-publication/accreditor-list';

/**
 * The accreditor route's whole decision: the entry is configured, and its hour is not spent. The key service parses
 * and bounds the list itself and refuses anything that is not a status list of that key's facet, so nothing else is
 * judged here. Throws `publication_refused` or `publication_unavailable`.
 */
export function createAccreditorLists(configured: AccreditorListsConfig, ports: AccreditorListsPorts) {
  const config = structuredClone(configured);
  return async function sign(request: unknown): Promise<{ signature: string }> {
    const refuse = (): never => { throw Error('publication_refused'); };
    const r = request as AccreditorListRequest;
    if (!keys(r, 'account,keyId,signingInput') || typeof r.signingInput !== 'string' || r.signingInput.length > MAX_LIST_INPUT || !SIGNING_INPUT.test(r.signingInput)) return refuse();
    const entries = config.entries.filter((e) => e.account === r.account && e.keyId === r.keyId);
    const entry = entries[0];
    if (!entry || entries.length !== 1) return refuse();
    if (!ports.ledger.attempt('accreditor:' + entry.account, Math.floor(ports.now() / 1000), config.maxPerHour)) return refuse();
    let signature: Uint8Array;
    try { signature = await ports.sign({ tenant: config.tenant, role: entry.role, keyId: entry.keyId, message: utf8(r.signingInput) }); } catch { throw Error('publication_unavailable'); }
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw Error('publication_unavailable');
    return { signature: b64u(signature) };
  };
}

// ── the vault Worker's side ───────────────────────────────────────────────────────────────────────────────

const SIGNATURE = /^[\w-]{86}$/;
/**
 * The vault Worker's client. `service` is a private binding to the station's publication listener (a Workers VPC
 * service over the operator's tunnel): no public address. The token goes in `x-ap-authorization`, because the tunnel
 * owns `authorization`. The answer is four signatures; the caller verifies each against its own pinned key.
 */
/** The private link ends at the publication process's loopback listener, which speaks plain HTTP: an `https` address is refused by the link. */
export const ESTATE_PUBLICATION_ORIGIN = 'http://127.0.0.1:' + estatePublicationPort;
export function estatePublicationClient(service: { fetch(input: string, init?: RequestInit): Promise<Response> } | undefined, token: string | undefined, estate: string,
  /** Which arrangement is asked: the station's publication process, or the estate's signer Worker at its own
   *  origin and route. Each knows only its own route. */
  arrangement: 'station' | 'direct' = 'station') {
  const address = arrangement === 'direct' ? ESTATE_SIGNER_ORIGIN + ESTATE_SIGNER_PATHS.publish : ESTATE_PUBLICATION_ORIGIN + ESTATE_PUBLICATION_PATH;
  return async function sign(input: { head: RevisionHead; lists: Record<ListPurpose, string> }): Promise<Record<ListPurpose | 'revision', Uint8Array>> {
    if (!service || typeof token !== 'string' || !/^[\w-]{43,128}$/.test(token)) throw Error('estate_publication_not_bound');
    let answer: Response;
    try {
      answer = await service.fetch(address, { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + token },
        body: JSON.stringify({ estate, head: input.head, lists: input.lists }), signal: AbortSignal.timeout(25_000) });
    } catch { throw Error('estate_publication_unavailable'); }
    if (answer.status !== 200) throw Error(answer.status === 429 ? 'estate_publication_limit' : answer.status === 403 ? 'estate_publication_refused' : 'estate_publication_unavailable');
    const body = await answer.json().catch(() => null) as EstatePublicationAnswer | null;
    if (!keys(body, 'lists,revision') || !keys(body!.lists, 'revocation,suspension,token') || !SIGNATURE.test(String(body!.revision)) ||
        PURPOSES.some((p) => typeof body!.lists[p] !== 'string' || !SIGNATURE.test(body!.lists[p]))) throw Error('estate_publication_unavailable');
    return { revocation: unb64u(body!.lists.revocation), suspension: unb64u(body!.lists.suspension), token: unb64u(body!.lists.token), revision: unb64u(body!.revision) };
  };
}
