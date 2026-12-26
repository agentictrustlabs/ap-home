// THE KEY SERVICE'S RELEASE SIGNER (Ring 0 spec 465 §6.2.3, the direct arrangement; decision register K44, K56).
//
// WHY IT EXISTS. The key service signs an issuing signature only under issuance evidence, and a status revision only
// under an independent publication approval, and no signing purpose of the key service writes either. Some party
// other than the estate's signer Worker must write them, and section 6.2.3 keeps that signature off Cloudflare.
//
// WHAT IT IS. ONE process on the operator's host for every estate on a key service (release-server.ts): a loopback
// listener that each estate's signer Worker reaches through one shared private network service. It signs with two
// managed keys that only the host's assigned identity can use (managed-es256.ts): no key file, no private key in
// this process. It narrows each key to one estate at a time:
//
//   a caller is one estate's signer Worker, known by its own token (`estates[].tokenHash`);
//   issuance evidence is written only for THAT estate's issuer facet key id, its issuer agent and its credential
//     types. The key service then releases a signature only from the key whose purpose is that facet, to a caller of
//     that estate's tenant;
//   a revision approval is written only for THAT estate's tenant, revision key and publication key id.
//
// The key service holds the same bound from its side: each of the two keys is listed there with the tenants of the
// rows here (faithkms ADR-0014 `key_tenants`), so evidence from these keys is refused for every other tenant.
//
// WHAT IT DOES NOT JUDGE. Whether a credential should be issued, or whether a revision is the one the chain carries:
// the estate's signer Worker decides that from its own pins and its own chain reads (estate-signer.ts), after the
// approver signed the child and the authority Worker judged the order. This signer adds no approval. It holds no
// key-service caller, so alone it can sign nothing an issuer key would sign.
//
//   presentation evidence (Ring 0 spec 467) is written only for a PRESENTER: a separate Worker with a token of its own
//     and no issuing or publishing right. It names one digest, one verifier and one request, never an issuer facet, so
//     no issuing key accepts it; and a presenter's token gets nothing else from this process.
//
// Adding an estate is one more row in the configuration file and a reload. No unit, port, network service or key.
//
// Pure over its ports; no Node module. The process is release-server.ts.
import { releaseSignerPort } from '../issuer-publication-stations.js';

type Jwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const SHA = /^[0-9a-f]{64}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x(?!0{40}$)[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ACCOUNT = /^eip155:[1-9][0-9]{0,18}:0x(?!0{40}$)[0-9a-f]{40}$/;
const FACET = /^issuer-key:[A-Za-z0-9_.:-]{1,189}$/;
const PUBLICATION = /^issuer-publication:[A-Za-z0-9._:-]{1,190}$/;
/** A verifier as OpenID4VP names it: a DID it proves with the key in its document. */
const VENUE = /^decentralized_identifier:did:web:[a-z0-9.-]{3,253}(?::[A-Za-z0-9._-]{1,128}){0,8}$/;
const WORD = /^[A-Za-z0-9._:-]{1,160}$/;
/** The types the issuing purpose never signs (faithkms akcs-auth evidence.rs `STATUS_LIST_TYPES`). */
const STATUS_TYPES = ['BitstringStatusListCredential', 'BitstringStatusList', 'TokenStatusList', 'StatusList2021Credential', 'statuslist+jwt', 'ap-status-revision+jwt'];
const REVISION_PURPOSE = 'ES256_STATUS_REVISION_SHA256';
/** The key service allows no clock leeway on `iat`: a revision approval is dated this far back and lives 60 seconds. */
const BACKDATE_S = 15;
const REVISION_LIFETIME_S = 60;
const ISSUANCE_LIFETIME_S = 30;
const PRESENTATION_LIFETIME_S = 30;

/** The loopback address the shared private network service fronts. Plain HTTP: the service is the private link. */
export const RELEASE_SIGNER_ORIGIN = 'http://127.0.0.1:' + releaseSignerPort;
export const RELEASE_ISSUANCE_PATH = '/v1/release/issuance';
export const RELEASE_REVISION_PATH = '/v1/release/revision';
export const RELEASE_PRESENTATION_PATH = '/v1/release/presentation';

const keys = (v: unknown, want: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === want;
const point = (v: unknown): v is Jwk => keys(v, 'crv,kty,x,y') && (v as Jwk).kty === 'EC' && (v as Jwk).crv === 'P-256' &&
  [(v as Jwk).x, (v as Jwk).y].every((c) => typeof c === 'string' && /^[\w-]{43}$/.test(c));
const httpsOrigin = (u: unknown): u is string => { try { return typeof u === 'string' && u.startsWith('https://') && new URL(u).origin === u; } catch { return false; } };

/** One estate, as the release signer knows it. All public. */
export interface ReleaseEstateRow {
  estate: string;
  /** SHA-256 (hex) of the estate signer Worker's token, and the window it is valid in (Unix seconds). */
  tokenHash: string; validFrom: number; expiresAt: number;
  /** The issuer agent (the evidence's subject), the vc+jwt facet key id and the type names the facet signs. */
  issuance: { subject: string; issuerKeyId: string; credentialTypes: string[] };
  /** The estate's tenant at the key service, its revision key there, that key's publication key id and the issuer account. */
  revision: { tenantId: string; keyId: string; publicationKeyId: string; issuer: string };
}
/** One estate's presenter (Ring 0 spec 467): who may ask for presentation evidence. All public. */
export interface ReleasePresenterRow { estate: string; tokenHash: string; validFrom: number; expiresAt: number }
export interface ReleaseSignerConfig {
  /** The key service's `[authority_evidence]` and `[revision_evidence]` issuer and audience, and each key's public half. */
  evidence: { issuer: string; audience: string; publicKeyJwk: Jwk };
  revision: { issuer: string; audience: string; publicKeyJwk: Jwk };
  estates: ReleaseEstateRow[];
  /** Absent: no presentation evidence is written for anyone. */
  presenters?: ReleasePresenterRow[];
}

/** Check the configuration (the authorities' public halves and the rows). Throws `release_not_configured`. */
export function releaseSignerConfig(value: unknown): ReleaseSignerConfig {
  const bad = (): never => { throw Error('release_not_configured'); };
  const c = value as ReleaseSignerConfig;
  if (!(keys(c, 'estates,evidence,revision') || keys(c, 'estates,evidence,presenters,revision')) || !Array.isArray(c.estates) || c.estates.length > 256) return bad();
  const presenters = c.presenters ?? [];
  if (!Array.isArray(presenters) || presenters.length > 256) return bad();
  for (const a of [c.evidence, c.revision])
    if (!keys(a, 'audience,issuer,publicKeyJwk') || !httpsOrigin(a.issuer) || typeof a.audience !== 'string' || !WORD.test(a.audience) || !point(a.publicKeyJwk)) return bad();
  // Two authorities, two keys: an issuance evidence token is never a revision approval (the key service requires it too).
  if (c.evidence.issuer === c.revision.issuer || c.evidence.audience === c.revision.audience || c.evidence.publicKeyJwk.x === c.revision.publicKeyJwk.x) return bad();
  for (const r of c.estates) {
    if (!keys(r, 'estate,expiresAt,issuance,revision,tokenHash,validFrom') || !ID.test(r.estate) || !SHA.test(r.tokenHash) ||
        !Number.isSafeInteger(r.validFrom) || !Number.isSafeInteger(r.expiresAt) || r.validFrom < 1 || r.validFrom >= r.expiresAt || r.expiresAt > 1e11 ||
        !keys(r.issuance, 'credentialTypes,issuerKeyId,subject') || !ADDRESS.test(r.issuance.subject) || !FACET.test(r.issuance.issuerKeyId) ||
        !Array.isArray(r.issuance.credentialTypes) || !r.issuance.credentialTypes.length || r.issuance.credentialTypes.length > 16 ||
        r.issuance.credentialTypes.some((t) => typeof t !== 'string' || !/^[A-Za-z0-9._:+-]{1,128}$/.test(t) || STATUS_TYPES.includes(t)) ||
        !keys(r.revision, 'issuer,keyId,publicationKeyId,tenantId') || !/^[a-z][a-z0-9-]{1,62}$/.test(r.revision.tenantId) || !UUID.test(r.revision.keyId) ||
        !PUBLICATION.test(r.revision.publicationKeyId) || !ACCOUNT.test(r.revision.issuer) ||
        // The revision's issuer is the issuance's subject: one issuer agent per estate.
        !r.revision.issuer.endsWith(':' + r.issuance.subject)) return bad();
  }
  for (const p of presenters)
    if (!keys(p, 'estate,expiresAt,tokenHash,validFrom') || !ID.test(p.estate) || !SHA.test(p.tokenHash) || !Number.isSafeInteger(p.validFrom) ||
        !Number.isSafeInteger(p.expiresAt) || p.validFrom < 1 || p.validFrom >= p.expiresAt || p.expiresAt > 1e11) return bad();
  // One presenter per estate, and no token that is good for issuing is good for presenting.
  if (new Set(presenters.map((p) => p.estate)).size !== presenters.length ||
      new Set([...c.estates, ...presenters].map((r) => r.tokenHash)).size !== c.estates.length + presenters.length) return bad();
  const distinct = (of: (r: ReleaseEstateRow) => string) => new Set(c.estates.map(of)).size === c.estates.length;
  // One estate, one token, one facet, one publication key, one revision key: a row never answers for another's.
  if (!distinct((r) => r.estate) || !distinct((r) => r.tokenHash) || !distinct((r) => r.issuance.issuerKeyId) ||
      !distinct((r) => r.revision.publicationKeyId) || !distinct((r) => r.revision.tenantId + ' ' + r.revision.keyId)) return bad();
  return c;
}

export interface ReleaseSignerPorts {
  /** Unix seconds. */
  now(): number;
  /** The two keys. Raw `r || s`, 64 bytes. They sign nothing but the tokens built here. */
  evidence: { sign(message: Uint8Array): Promise<Uint8Array> };
  revision: { sign(message: Uint8Array): Promise<Uint8Array> };
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const b64u = (bytes: Uint8Array) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/** RFC 7638 thumbprint of a P-256 public key: the `kid` the key service's JWKS file names. */
export async function releaseKeyId(jwk: Jwk): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })))));
}

async function tokenRow<R extends ReleasePresenterRow>(rows: readonly R[], token: string | undefined, now: number): Promise<R> {
  const refuse = (): never => { throw Error('release_refused'); };
  if (typeof token !== 'string' || !/^[\w-]{43,256}$/.test(token)) return refuse();
  const seen = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  // Every row is compared, in full, whichever matches.
  let found: R | undefined;
  for (const row of rows) {
    let differ = 0;
    for (let i = 0; i < 64; i++) differ |= seen.charCodeAt(i) ^ row.tokenHash.charCodeAt(i);
    if (differ === 0) found = row;
  }
  if (!found || found.validFrom > now || found.expiresAt <= now) return refuse();
  return found;
}

/**
 * The two releases. Each takes the caller's token and a request, and returns one token for the key service, or throws
 * `release_refused` (never signed for this caller) or `release_unavailable` (a key could not sign).
 */
export function createReleaseSigner(configured: ReleaseSignerConfig, ports: ReleaseSignerPorts) {
  const config = releaseSignerConfig(configured);
  const refuse = (): never => { throw Error('release_refused'); };
  const signed = async (key: { sign(m: Uint8Array): Promise<Uint8Array> }, kid: string, body: Record<string, unknown>) => {
    const input = b64u(utf8(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' }))) + '.' + b64u(utf8(JSON.stringify(body)));
    let signature: Uint8Array;
    try { signature = await key.sign(utf8(input)); } catch { throw Error('release_unavailable'); }
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw Error('release_unavailable');
    return input + '.' + b64u(signature);
  };
  let kids: Promise<[string, string]> | undefined;
  const kid = () => (kids ??= Promise.all([releaseKeyId(config.evidence.publicKeyJwk), releaseKeyId(config.revision.publicKeyJwk)]));
  return {
    /** Issuance evidence for one credential of the caller's own estate: its facet, its issuer agent, one of its types. */
    async issuance(token: string | undefined, request: unknown): Promise<{ evidenceToken: string; expiresAt: number }> {
      const now = ports.now();
      const row = await tokenRow(config.estates, token, now);
      const r = request as { claims?: Record<string, unknown>; until?: unknown };
      if (!keys(r, 'claims,until') || !r.claims || typeof r.claims !== 'object' || Array.isArray(r.claims) || !Number.isSafeInteger(r.until)) return refuse();
      const { digest, issuer_key_id, credential_type, suite, credential_digest, ...rest } = r.claims;
      if (Object.keys(rest).length || typeof digest !== 'string' || !HEX32.test(digest) || issuer_key_id !== row.issuance.issuerKeyId ||
          typeof credential_type !== 'string' || !row.issuance.credentialTypes.includes(credential_type) ||
          (suite !== undefined && (typeof suite !== 'string' || !WORD.test(suite))) ||
          (credential_digest !== undefined && (typeof credential_digest !== 'string' || !HEX32.test(credential_digest)))) return refuse();
      const exp = Math.min(now + ISSUANCE_LIFETIME_S, r.until as number);
      if (exp <= now) return refuse();
      const body = { digest, issuer_key_id, credential_type, ...(suite === undefined ? {} : { suite }), ...(credential_digest === undefined ? {} : { credential_digest }),
        iss: config.evidence.issuer, aud: config.evidence.audience, sub: row.issuance.subject, iat: now, nbf: now, exp, jti: crypto.randomUUID() };
      return { evidenceToken: await signed(ports.evidence, (await kid())[0], body), expiresAt: exp };
    },
    /** A publication approval for one revision of the caller's own estate: its tenant, its revision key, its issuer. */
    async revision(token: string | undefined, request: unknown): Promise<{ evidenceToken: string }> {
      const now = ports.now();
      const row = await tokenRow(config.estates, token, now);
      const r = request as { sequence?: unknown; digest?: unknown };
      if (!keys(r, 'digest,sequence') || !Number.isSafeInteger(r.sequence) || (r.sequence as number) < 1 || typeof r.digest !== 'string' || !HEX32.test(r.digest)) return refuse();
      const iat = now - BACKDATE_S;
      const body = { iss: config.revision.issuer, aud: config.revision.audience, sub: row.revision.issuer, iat, exp: iat + REVISION_LIFETIME_S,
        tenant_id: row.revision.tenantId, key_id: row.revision.keyId, publication_key_id: row.revision.publicationKeyId,
        status_sequence: String(r.sequence), signing_purpose: REVISION_PURPOSE, digest: r.digest };
      return { evidenceToken: await signed(ports.revision, (await kid())[1], body) };
    },
    /** Presentation evidence for one signature: the digest, the verifier it is for and the request it answers. */
    async presentation(token: string | undefined, request: unknown): Promise<{ evidenceToken: string; expiresAt: number }> {
      const now = ports.now();
      await tokenRow(config.presenters ?? [], token, now);
      const r = request as Record<string, unknown>;
      if (!keys(r, 'digest,holder,request,until,venue') || typeof r.digest !== 'string' || !HEX32.test(r.digest) || typeof r.request !== 'string' || !HEX32.test(r.request) ||
          typeof r.holder !== 'string' || !ADDRESS.test(r.holder) || typeof r.venue !== 'string' || !VENUE.test(r.venue) || !Number.isSafeInteger(r.until)) return refuse();
      const exp = Math.min(now + PRESENTATION_LIFETIME_S, r.until as number);
      if (exp <= now) return refuse();
      const body = { digest: r.digest, venue: r.venue, predicate_digest: r.request, iss: config.evidence.issuer, aud: config.evidence.audience,
        sub: r.holder, iat: now, nbf: now, exp, jti: crypto.randomUUID() };
      return { evidenceToken: await signed(ports.evidence, (await kid())[0], body), expiresAt: exp };
    },
  };
}
export type ReleaseSigner = ReturnType<typeof createReleaseSigner>;

/** The message whose digest a scope probe's evidence names: no credential's signing input. */
export const RELEASE_PROBE_MESSAGE = 'ap-release-signer-scope-probe';
const PROBE_TYPE = 'ap-release-scope-probe';
const PROBE_LIFETIME_S = 300;
/**
 * A PROBE token for the operator (release-server.ts `--probe`): issuance evidence of this estate's facet for the
 * digest of `RELEASE_PROBE_MESSAGE` and a credential type no estate issues, good for five minutes. It exists to show
 * the key service's tenant scope from outside: presented by a caller of ANOTHER tenant it must be refused as out of
 * scope. It is evidence for no credential; without the estate's own issuing caller it releases no signature.
 */
export async function releaseProbe(configured: ReleaseSignerConfig, ports: ReleaseSignerPorts, estate: string): Promise<string> {
  const config = releaseSignerConfig(configured);
  const row = config.estates.find((r) => r.estate === estate);
  if (!row) throw Error('release_refused');
  const now = ports.now();
  const digest = '0x' + hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(RELEASE_PROBE_MESSAGE))));
  const input = b64u(utf8(JSON.stringify({ alg: 'ES256', kid: await releaseKeyId(config.evidence.publicKeyJwk), typ: 'JWT' }))) + '.' +
    b64u(utf8(JSON.stringify({ digest, issuer_key_id: row.issuance.issuerKeyId, credential_type: PROBE_TYPE, iss: config.evidence.issuer, aud: config.evidence.audience,
      sub: row.issuance.subject, iat: now, nbf: now, exp: now + PROBE_LIFETIME_S, jti: crypto.randomUUID() })));
  let signature: Uint8Array;
  try { signature = await ports.evidence.sign(utf8(input)); } catch { throw Error('release_unavailable'); }
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw Error('release_unavailable');
  return input + '.' + b64u(signature);
}

/**
 * The configuration after a reload. Rows may change; the two authorities may not (a key or an issuer is a restart
 * and a key-service change, never a reload). Throws `release_not_configured` and the caller keeps what it runs.
 */
export function reloadedReleaseConfig(running: ReleaseSignerConfig, next: unknown): ReleaseSignerConfig {
  const config = releaseSignerConfig(next);
  if (JSON.stringify([config.evidence, config.revision]) !== JSON.stringify([running.evidence, running.revision])) throw Error('release_not_configured');
  return config;
}

/**
 * One request to the release signer, as the process hands it over: the method, the path, the caller's
 * `x-ap-authorization` and the body. Fixed answers; nothing of the request or a token is logged or echoed.
 */
export async function releaseSignerRequest(request: Request, signer: () => ReleaseSigner | Promise<ReleaseSigner>): Promise<Response> {
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  try {
    const path = request.url.startsWith(RELEASE_SIGNER_ORIGIN + '/') ? request.url.slice(RELEASE_SIGNER_ORIGIN.length) : '';
    const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('x-ap-authorization') ?? '')?.[1];
    if (request.method !== 'POST' || ![RELEASE_ISSUANCE_PATH, RELEASE_REVISION_PATH, RELEASE_PRESENTATION_PATH].includes(path) || !token ||
        !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) throw Error('release_refused');
    const text = await request.text();
    if (text.length > 4096) throw Error('release_refused');
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw Error('release_refused'); }
    const release = await signer();
    return Response.json(path === RELEASE_ISSUANCE_PATH ? await release.issuance(token, body)
      : path === RELEASE_REVISION_PATH ? await release.revision(token, body) : await release.presentation(token, body), { headers });
  } catch (e) {
    const said = e instanceof Error && (e.message === 'release_unavailable' || e.message === 'release_not_configured') ? e.message : 'release_refused';
    console.warn(JSON.stringify({ kind: 'release_signer_refused', error: said }));
    return Response.json({ error: said === 'release_refused' ? said : 'release_unavailable' }, { status: said === 'release_refused' ? 403 : 503, headers });
  }
}

// ── the estate signer's side ──────────────────────────────────────────────────────────────────────────────

export interface ReleaseBinding { fetch(request: Request): Promise<Response> }
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/;

/** The estate signer Worker's client: the shared private network service to the operator's host, and the Worker's
 *  own token (in `x-ap-authorization`: the private link owns `authorization`). Throws `release_unavailable`. */
export function releaseClient(binding: ReleaseBinding | undefined, token: string | undefined) {
  const ask = async (path: string, body: object): Promise<Record<string, unknown>> => {
    if (typeof binding?.fetch !== 'function' || typeof token !== 'string' || !/^[\w-]{43,256}$/.test(token)) throw Error('release_unavailable');
    let answer: Response;
    try {
      answer = await binding.fetch(new Request(RELEASE_SIGNER_ORIGIN + path, { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + token }, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000) }));
    } catch { throw Error('release_unavailable'); }
    if (answer.status !== 200) throw Error('release_unavailable');
    const out = await answer.json().catch(() => null) as Record<string, unknown> | null;
    if (!out || typeof out !== 'object' || typeof out.evidenceToken !== 'string' || out.evidenceToken.length > 4096 || !TOKEN.test(out.evidenceToken)) throw Error('release_unavailable');
    return out;
  };
  return {
    /** The evidence signer port of the estate's issue checker (estate-evidence-broker.ts `authority`). */
    authority: { kid: 'release-signer', async mint(_sub: string, expiresAt: number, claims: Record<string, string>): Promise<{ token: string; expiresAt: number }> {
      const out = await ask(RELEASE_ISSUANCE_PATH, { claims, until: Math.floor(expiresAt / 1000) });
      if (!Number.isSafeInteger(out.expiresAt) || Object.keys(out).length !== 2) throw Error('release_unavailable');
      return { token: out.evidenceToken as string, expiresAt: (out.expiresAt as number) * 1000 };
    } },
    /** The approval port of the estate's revision checker (estate-publication-broker.ts `approve`). */
    async approve(input: { sequence: number; digest: string }): Promise<string> {
      const out = await ask(RELEASE_REVISION_PATH, { sequence: input.sequence, digest: input.digest });
      if (Object.keys(out).length !== 1) throw Error('release_unavailable');
      return out.evidenceToken as string;
    },
    /** The presenter's evidence (presenter.ts): one signature, for one verifier and one request. */
    async presentation(input: { digest: string; venue: string; request: string; holder: string; until: number }): Promise<string> {
      const out = await ask(RELEASE_PRESENTATION_PATH, input);
      if (!Number.isSafeInteger(out.expiresAt) || Object.keys(out).length !== 2) throw Error('release_unavailable');
      return out.evidenceToken as string;
    },
  };
}
