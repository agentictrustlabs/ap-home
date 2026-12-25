// THE KEY SERVICE'S RELEASE SIGNER (Ring 0 spec 465 §6.2.3, the direct arrangement; decision register K44, K56).
//
// WHY IT EXISTS. The key service signs an issuing signature only under issuance evidence, and a status revision only
// under an independent publication approval. It verifies both with ONE pinned verifier each for the whole service
// (`[authority_evidence]`, `[revision_evidence]`): a token names a digest and a facet, never a tenant. A key the
// service trusts for evidence is therefore a trust anchor across every tenant, and it cannot be handed to each
// estate. This is the one place that holds the two keys. It is the operator's, deployed once per key service, and it
// narrows each key to one estate at a time:
//
//   a caller is one estate's signer Worker, known by its own token (`estates[].tokenHash`);
//   issuance evidence is written only for THAT estate's issuer facet key id, its issuer agent and its credential
//     types. The key service then releases a signature only from the key whose purpose is that facet, to a caller of
//     that estate's tenant;
//   a revision approval is written only for THAT estate's tenant, revision key and publication key id.
//
// WHAT IT DOES NOT JUDGE. Whether a credential should be issued, or whether a revision is the one the chain carries:
// the estate's signer Worker decides that from its own pins and its own chain reads (estate-signer.ts), after the
// approver signed the child and the authority Worker judged the order. This signer adds no approval. It holds no
// key-service caller, so alone it can sign nothing an issuer key would sign.
//
// Pure over its ports; no Node module. The Worker is release-signer-worker.ts.
type Jwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const SHA = /^[0-9a-f]{64}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x(?!0{40}$)[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ACCOUNT = /^eip155:[1-9][0-9]{0,18}:0x(?!0{40}$)[0-9a-f]{40}$/;
const FACET = /^issuer-key:[A-Za-z0-9_.:-]{1,189}$/;
const PUBLICATION = /^issuer-publication:[A-Za-z0-9._:-]{1,190}$/;
const WORD = /^[A-Za-z0-9._:-]{1,160}$/;
/** The types the issuing purpose never signs (faithkms akcs-auth evidence.rs `STATUS_LIST_TYPES`). */
const STATUS_TYPES = ['BitstringStatusListCredential', 'BitstringStatusList', 'TokenStatusList', 'StatusList2021Credential', 'statuslist+jwt', 'ap-status-revision+jwt'];
const REVISION_PURPOSE = 'ES256_STATUS_REVISION_SHA256';
/** The key service allows no clock leeway on `iat`: a revision approval is dated this far back and lives 60 seconds. */
const BACKDATE_S = 15;
const REVISION_LIFETIME_S = 60;
const ISSUANCE_LIFETIME_S = 30;

export const RELEASE_SIGNER_ORIGIN = 'https://issuance-release.internal';
export const RELEASE_ISSUANCE_PATH = '/v1/release/issuance';
export const RELEASE_REVISION_PATH = '/v1/release/revision';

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
export interface ReleaseSignerConfig {
  /** The key service's `[authority_evidence]` and `[revision_evidence]` issuer and audience, and each key's public half. */
  evidence: { issuer: string; audience: string; publicKeyJwk: Jwk };
  revision: { issuer: string; audience: string; publicKeyJwk: Jwk };
  estates: ReleaseEstateRow[];
}

/** Parse `RELEASE_CONFIG`. Throws `release_not_configured`. */
export function releaseSignerConfig(value: unknown): ReleaseSignerConfig {
  const bad = (): never => { throw Error('release_not_configured'); };
  const c = value as ReleaseSignerConfig;
  if (!keys(c, 'estates,evidence,revision') || !Array.isArray(c.estates) || c.estates.length > 256) return bad();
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

/** A signer over a private P-256 JWK held as this Worker's secret, held to the public half the configuration pins. */
export async function releaseKey(privateJwk: string | undefined, pinned: Jwk): Promise<{ sign(message: Uint8Array): Promise<Uint8Array> }> {
  const bad = (): never => { throw Error('release_not_configured'); };
  let jwk: Record<string, unknown>;
  try { jwk = JSON.parse(privateJwk ?? '') as Record<string, unknown>; } catch { return bad(); }
  if (jwk?.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.x !== pinned.x || jwk.y !== pinned.y || typeof jwk.d !== 'string') return bad();
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pinned.x, y: pinned.y, d: jwk.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']).catch(bad);
  return { sign: async (message) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, message as BufferSource)) };
}

async function tokenRow(config: ReleaseSignerConfig, token: string | undefined, now: number): Promise<ReleaseEstateRow> {
  const refuse = (): never => { throw Error('release_refused'); };
  if (typeof token !== 'string' || !/^[\w-]{43,256}$/.test(token)) return refuse();
  const seen = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  // Every row is compared, in full, whichever matches.
  let found: ReleaseEstateRow | undefined;
  for (const row of config.estates) {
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
      const row = await tokenRow(config, token, now);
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
      const row = await tokenRow(config, token, now);
      const r = request as { sequence?: unknown; digest?: unknown };
      if (!keys(r, 'digest,sequence') || !Number.isSafeInteger(r.sequence) || (r.sequence as number) < 1 || typeof r.digest !== 'string' || !HEX32.test(r.digest)) return refuse();
      const iat = now - BACKDATE_S;
      const body = { iss: config.revision.issuer, aud: config.revision.audience, sub: row.revision.issuer, iat, exp: iat + REVISION_LIFETIME_S,
        tenant_id: row.revision.tenantId, key_id: row.revision.keyId, publication_key_id: row.revision.publicationKeyId,
        status_sequence: String(r.sequence), signing_purpose: REVISION_PURPOSE, digest: r.digest };
      return { evidenceToken: await signed(ports.revision, (await kid())[1], body) };
    },
  };
}
export type ReleaseSigner = ReturnType<typeof createReleaseSigner>;

/** One request to the release signer's Worker. Fixed answers; nothing of the request or a token is logged or echoed. */
export async function releaseSignerRequest(request: Request, signer: () => ReleaseSigner | Promise<ReleaseSigner>): Promise<Response> {
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  try {
    const path = request.url.startsWith(RELEASE_SIGNER_ORIGIN + '/') ? request.url.slice(RELEASE_SIGNER_ORIGIN.length) : '';
    const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('x-ap-authorization') ?? '')?.[1];
    if (request.method !== 'POST' || (path !== RELEASE_ISSUANCE_PATH && path !== RELEASE_REVISION_PATH) || !token ||
        !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '') ||
        ['authorization', 'cookie', 'origin', 'sec-fetch-site'].some((name) => request.headers.has(name))) throw Error('release_refused');
    const text = await request.text();
    if (text.length > 4096) throw Error('release_refused');
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw Error('release_refused'); }
    const release = await signer();
    return Response.json(path === RELEASE_ISSUANCE_PATH ? await release.issuance(token, body) : await release.revision(token, body), { headers });
  } catch (e) {
    const said = e instanceof Error && (e.message === 'release_unavailable' || e.message === 'release_not_configured') ? e.message : 'release_refused';
    console.warn(JSON.stringify({ kind: 'release_signer_refused', error: said }));
    return Response.json({ error: said === 'release_refused' ? said : 'release_unavailable' }, { status: said === 'release_refused' ? 403 : 503, headers });
  }
}

// ── the estate signer's side ──────────────────────────────────────────────────────────────────────────────

export interface ReleaseBinding { fetch(request: Request): Promise<Response> }
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/;

/** The estate signer Worker's client: a private service binding and its own token. Throws `release_unavailable`. */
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
  };
}
