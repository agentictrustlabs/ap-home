// THE ESTATE'S ISSUER, PUBLISHED — spec 461 §3.3 and §5 (W4), served at the estate Home's host (O1) through the Home.
//
//   GET /issuer/did/<address>                         the issuer's did:web document, GENERATED from chain state
//   GET /issuer/status/<facetKeyId>/<purpose>/<n>     its signed status list (`vc+jwt` Bitstring, or `statuslist+jwt`)
//
// The issuer is the estate's connect service agent, as the build's `issuer` step published it into the runtime's
// `ISSUER` setting (apps/shared/src/estate-issuer.ts): its facet documents and their anchors, public data only.
//
// THE DID DOCUMENT is a pure function of the chain (D1): each declared facet is checked live — its hash, the issuer's
// ERC-1271 signature over it, its anchor and the anchor's content not revoked (ATT-2) — and only the live ones become
// verification methods. A facet that is not live on chain is simply not in the document. Removing the document grants
// or revokes nothing; our own verifiers read the chain, not this.
//
// THE STATUS LISTS (D3, S1–S5): two Bitstring lists (revocation, suspension) for the `es256-vc-jose` facet and one Token
// Status List for the `es256-sd-jwt` facet, each ≥ 131,072 entries, valid ≤ 48 hours, signed by THE FACET'S OWN KEY in
// the key vault under `ES256_STATUS_SHA256` (S3) — through the issuer caller's token (AKCS_ISSUER_TOKEN), never the
// runtime's own caller. A list is a projection (S4): cached in the runtime's OPS database, rebuilt on a miss, and
// re-signed daily by the hourly cron whether or not anything changed (S2). No estate has a `credential.status:` record
// yet (the revoke / suspend / reinstate acts are their own change), so today's projection is the empty list.
//
// NO FALLBACK SIGNER. The key service signs a P-256 issuing key only under issuance evidence; an estate whose runtime
// cannot mint that evidence, or whose issuer caller is not bound, answers 503 `status_signer_unavailable` with the
// reason — and the list is not served. It is never signed by another key (ADR-0013).

import { buildIssuerDidDocument, issuerDidWeb } from '@agenticprimitives/registry-kit';
import { buildStatusListCredential, createStatusBitstring, encodeStatusList, issueVcJwt, type VcJwtIssuanceEvidenceClaims, type VcJwtSignContext } from '@agenticprimitives/verifiable-credentials';
import { buildStatusListToken, createTokenStatusList } from '@agenticprimitives/privacy-credentials';
import { createAkcsEs256Signer } from '@agenticprimitives/key-custody';
import { createEs256EvidenceMinter } from '@agenticprimitives/delegation';
import { createPublicClient, http } from 'viem';
import { classifiedSignatureVerifier } from '@ap-home/shared/classified-signature';
import {
  STATUS_LIST_VALIDITY_MS, STATUS_PURPOSES, facetLiveness, issuerDidChainView, issuerDidHost, parseEstateIssuer, parseStatusPath, statusListDue, statusListUrl,
  type EstateIssuerFacetEntry, type EstateIssuerV1, type FacetLiveness, type StatusPurpose,
} from '@ap-home/shared/estate-issuer';
import { agenticKmsConfig, type AkcsEnv } from './akcs.js';
import { chainFor } from './chain.js';

/** A signed list as the cache holds it. */
export interface CachedStatusList { body: string; validFrom: number; validUntil: number }

/** ES256 over SHA-256(message) by a facet's key: raw 64-byte r||s. */
export interface StatusSigner { readonly alg: 'ES256'; sign(message: Uint8Array, context?: VcJwtSignContext): Promise<Uint8Array>; publicJwk?(): { x: string; y: string } }

export type StatusSignerFor = (facet: EstateIssuerFacetEntry) => Promise<{ signer: StatusSigner; evidence: (claims: VcJwtIssuanceEvidenceClaims | { digest: string; issuer_key_id: string; credential_type: string }) => Promise<VcJwtSignContext> } | { unavailable: string }>;

export interface IssuerPublishDeps {
  issuer: EstateIssuerV1;
  /** The Home's origin (`BROKER_ISS`): the DID's host, and the base of every status list URL. */
  homeOrigin: string;
  /** Which declared facets are live on chain now. */
  liveness: () => Promise<FacetLiveness[]>;
  cache: { get(url: string): Promise<CachedStatusList | null>; put(url: string, list: CachedStatusList): Promise<void> };
  signerFor: StatusSignerFor;
  /** The list's content: the projection of the facet's `credential.status:` records (S4). Today, none exist. */
  listBits?: (facet: EstateIssuerFacetEntry, purpose: StatusPurpose) => Promise<Uint8Array | null>;
  now: () => number;
}

export type Served = { status: number; body: string; contentType: string; cacheSeconds?: number };
const json = (status: number, v: unknown, cacheSeconds?: number): Served => ({ status, body: JSON.stringify(v), contentType: status === 200 ? 'application/did+json' : 'application/json', ...(cacheSeconds !== undefined ? { cacheSeconds } : {}) });
const refusal = (status: number, error: string, reason?: string): Served => ({ status, body: JSON.stringify({ error, ...(reason ? { reason } : {}) }), contentType: 'application/json' });

/** GET /issuer/did/<address> — the document, generated now from the chain. */
export async function serveIssuerDid(deps: IssuerPublishDeps, address: string): Promise<Served> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return refusal(404, 'not_found');
  if (address.toLowerCase() !== deps.issuer.agent.toLowerCase()) return refusal(404, 'not_found', 'this estate publishes one issuer');
  let live: FacetLiveness[];
  try { live = await deps.liveness(); } catch (e) { return refusal(503, 'chain_unavailable', e instanceof Error ? e.message.slice(0, 200) : String(e)); }
  // A chain we could not read is not "no facets": the document would then be a false statement about the chain.
  const unreadable = live.find((l) => !l.live && l.reason.startsWith('unreadable'));
  if (unreadable && !unreadable.live) return refusal(503, 'chain_unavailable', unreadable.reason);
  const doc = buildIssuerDidDocument({ address: deps.issuer.agent, host: issuerDidHost(deps.homeOrigin) }, issuerDidChainView(deps.issuer, live, deps.homeOrigin));
  return json(200, doc, 300);
}

/** GET /issuer/status/<facetKeyId>/<purpose>/<n> — the cached list, or a freshly signed one when it is missing or due. */
export async function serveIssuerStatus(deps: IssuerPublishDeps, path: string): Promise<Served> {
  const p = parseStatusPath(path);
  if (!p || p.n !== 0) return refusal(404, 'not_found');
  const facet = deps.issuer.facets.find((f) => f.document.facet.keyId === p.keyId);
  if (!facet || !STATUS_PURPOSES[facet.suite].includes(p.purpose)) return refusal(404, 'not_found');
  const url = statusListUrl(deps.homeOrigin, p.keyId, p.purpose, p.n);
  const now = deps.now();
  const cached = await deps.cache.get(url);
  if (cached && !statusListDue(cached, now)) return served(facet, cached, now);
  const signed = await signStatusList(deps, facet, p.purpose, url, now);
  if ('unavailable' in signed) {
    // A list still within its 48 hours is served while the re-sign waits — it is the SAME signed list, not a fallback;
    // past its window it is never served (S2: a verifier refuses it anyway).
    if (cached && cached.validUntil > now) return served(facet, cached, now);
    return refusal(503, 'status_signer_unavailable', signed.unavailable);
  }
  await deps.cache.put(url, signed);
  return served(facet, signed, now);
}

function served(facet: EstateIssuerFacetEntry, list: CachedStatusList, now: number): Served {
  const left = Math.max(0, Math.floor((list.validUntil - now) / 1000));
  return { status: 200, body: list.body, contentType: facet.suite === 'es256-vc-jose' ? 'application/vc+jwt' : 'application/statuslist+jwt', cacheSeconds: Math.min(3600, left) };
}

const b64u = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const sha256Hex = async (bytes: Uint8Array): Promise<`0x${string}`> =>
  `0x${[...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

/** Build and sign one list (S1: ≥ 131,072 entries; S2: valid 48 hours from now). */
export async function signStatusList(deps: IssuerPublishDeps, facet: EstateIssuerFacetEntry, purpose: StatusPurpose, url: string, now: number): Promise<CachedStatusList | { unavailable: string }> {
  const s = await deps.signerFor(facet);
  if ('unavailable' in s) return s;
  const validFrom = now;
  const validUntil = now + STATUS_LIST_VALIDITY_MS;
  const f = facet.document.facet;
  try {
    if (purpose === 'token') {
      const list = (await deps.listBits?.(facet, purpose)) ?? createTokenStatusList();
      const body = await buildStatusListToken({
        uri: url, keyId: f.keyId, list, issuedAt: Math.floor(validFrom / 1000), expiresAt: Math.floor(validUntil / 1000), ttl: 3600,
        sign: async (input) => b64u(await s.signer.sign(input, await s.evidence({ digest: await sha256Hex(input), issuer_key_id: f.keyId, credential_type: 'TokenStatusList' }))),
      });
      return { body, validFrom, validUntil };
    }
    const bits = (await deps.listBits?.(facet, purpose)) ?? createStatusBitstring();
    const issuerDid = issuerDidWeb(issuerDidHost(deps.homeOrigin), deps.issuer.agent);
    const credential = buildStatusListCredential({ issuerDid, listId: url, purpose, encodedList: await encodeStatusList(bits), validFrom: new Date(validFrom).toISOString(), validUntil: new Date(validUntil).toISOString() });
    const body = await issueVcJwt(credential, {
      facet: { subjectAgent: f.subjectAgent as `0x${string}`, keyId: f.keyId, suite: f.suite, ...(f.publicKeyJwk ? { publicKeyJwk: f.publicKeyJwk } : {}), ...(f.credentialTypes ? { credentialTypes: f.credentialTypes } : {}) },
      signer: s.signer,
      evidence: (claims) => s.evidence(claims),
    });
    return { body, validFrom, validUntil };
  } catch (e) {
    // The key service's refusal (unknown purpose, no evidence) is the reason the list is not served — said, not hidden.
    return { unavailable: e instanceof Error ? e.message.slice(0, 240) : String(e) };
  }
}

/** The hourly cron: re-sign every list that is missing or due (S2 — daily, whether or not anything changed). */
export async function resignDueStatusLists(deps: IssuerPublishDeps): Promise<{ signed: string[]; unavailable: Array<{ url: string; reason: string }> }> {
  const out = { signed: [] as string[], unavailable: [] as Array<{ url: string; reason: string }> };
  const now = deps.now();
  for (const facet of deps.issuer.facets) {
    for (const purpose of STATUS_PURPOSES[facet.suite]) {
      const url = statusListUrl(deps.homeOrigin, facet.document.facet.keyId, purpose, 0);
      if (!statusListDue(await deps.cache.get(url), now)) continue;
      const signed = await signStatusList(deps, facet, purpose, url, now);
      if ('unavailable' in signed) { out.unavailable.push({ url, reason: signed.unavailable }); continue; }
      await deps.cache.put(url, signed);
      out.signed.push(url);
    }
  }
  return out;
}

// ── the deployment's seams ──────────────────────────────────────────────────────────────────────────────────────

export interface IssuerPublishEnv extends AkcsEnv {
  /** The issuer the build's `issuer` step published (derived from the estate's declaration). Unset ⇒ no issuer. */
  ISSUER?: string;
  /** The Home's origin (derived: `BROKER_ISS`). */
  BROKER_ISS?: string;
  RPC_URL?: string;
  CHAIN_ID?: string;
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
  /** The issuer caller's token (bound by the `issuer` step to the two issuing keys and the two issuer purposes). */
  AKCS_ISSUER_TOKEN?: string;
  /** The issuance-evidence seam the spec-444 issuer uses (credential-issuer-deps.ts) — the same one, not a second. */
  ISSUANCE_EVIDENCE_ES256_KEY?: string;
  ISSUANCE_EVIDENCE_ISSUER?: string;
  ISSUANCE_EVIDENCE_AUDIENCE?: string;
  OPS?: D1Database;
}

const CACHE_SCHEMA = 'CREATE TABLE IF NOT EXISTS issuer_status_lists (url TEXT PRIMARY KEY, body TEXT NOT NULL, valid_from INTEGER NOT NULL, valid_until INTEGER NOT NULL)';

/** The OPS database as the lists' cache (a projection: losing it loses nothing, S4). */
export function d1StatusCache(db: D1Database): IssuerPublishDeps['cache'] {
  let ready: Promise<unknown> | null = null;
  const ensure = () => (ready ??= db.prepare(CACHE_SCHEMA).run());
  return {
    async get(url) {
      await ensure();
      const r = await db.prepare('SELECT body, valid_from, valid_until FROM issuer_status_lists WHERE url = ?').bind(url).first<{ body: string; valid_from: number; valid_until: number }>();
      return r ? { body: r.body, validFrom: Number(r.valid_from), validUntil: Number(r.valid_until) } : null;
    },
    async put(url, list) {
      await ensure();
      await db.prepare('INSERT OR REPLACE INTO issuer_status_lists (url, body, valid_from, valid_until) VALUES (?, ?, ?, ?)').bind(url, list.body, list.validFrom, list.validUntil).run();
    },
  };
}

/** The deps from this deployment's settings; null when the estate has no issuer (every route then answers 404). */
export function issuerPublishDeps(env: IssuerPublishEnv): IssuerPublishDeps | null {
  const issuer = parseEstateIssuer(env.ISSUER);
  if (!issuer) return null;
  const homeOrigin = (env.BROKER_ISS ?? '').trim();
  if (!/^https?:\/\//.test(homeOrigin)) throw new Error('ISSUER is set but BROKER_ISS (the Home origin) is not');
  if (!env.OPS) throw new Error('ISSUER is set but the OPS database is not bound');
  const client = createPublicClient({ chain: chainFor(env), transport: http(env.RPC_URL) });
  const signatures = classifiedSignatureVerifier(client as never, { usv: env.UNIVERSAL_SIGNATURE_VALIDATOR });
  const minter = env.ISSUANCE_EVIDENCE_ES256_KEY && env.ISSUANCE_EVIDENCE_ISSUER && env.ISSUANCE_EVIDENCE_AUDIENCE
    ? createEs256EvidenceMinter({ privateKeyHex: env.ISSUANCE_EVIDENCE_ES256_KEY, issuer: env.ISSUANCE_EVIDENCE_ISSUER, audience: env.ISSUANCE_EVIDENCE_AUDIENCE })
    : null;
  return {
    issuer, homeOrigin,
    liveness: () => facetLiveness(issuer, { client: client as never, signatures, nowMs: Date.now() }),
    cache: d1StatusCache(env.OPS),
    signerFor: async (facet) => {
      if (!env.AKCS_ISSUER_TOKEN) return { unavailable: 'the issuer caller is not bound in the key vault (no AKCS_ISSUER_TOKEN) — the build\'s issuer step binds it once the key service knows ES256_STATUS_SHA256' };
      if (!minter) return { unavailable: 'this estate has no issuance-evidence minter: the key service signs an issuing key only under issuance evidence, and none can be made here without a raw key (spec 461 W4: an owner decision)' };
      const signer = await createAkcsEs256Signer(agenticKmsConfig({ ...env, AKCS_TOKEN: env.AKCS_ISSUER_TOKEN }), { keyId: facet.akcsKeyId, signingPurpose: 'ES256_STATUS_SHA256' });
      const jwk = signer.publicJwk();
      const want = facet.document.facet.publicKeyJwk as { x?: string; y?: string } | undefined;
      if (jwk.x !== want?.x || jwk.y !== want?.y) return { unavailable: `the key vault's key ${facet.akcsKeyId} is not the facet's key` };
      return {
        signer,
        evidence: async (claims) => ({ evidenceToken: await minter.mint(issuer.agent, claims as unknown as Record<string, string>), audience: facet.document.facet.keyId }),
      };
    },
    now: () => Date.now(),
  };
}

/** One route's answer as a Response. */
export function asResponse(s: Served): Response {
  return new Response(s.body, { status: s.status, headers: { 'content-type': s.contentType, 'access-control-allow-origin': '*', ...(s.cacheSeconds !== undefined ? { 'cache-control': `public, max-age=${s.cacheSeconds}` } : { 'cache-control': 'no-store' }) } });
}

/** For the routes: the deps, or the answer when there are none (no issuer) or they are misconfigured. */
export function issuerDepsOr(env: IssuerPublishEnv): IssuerPublishDeps | Served {
  try {
    return issuerPublishDeps(env) ?? refusal(404, 'not_found', 'this estate has no issuer yet');
  } catch (e) {
    return refusal(503, 'issuer_misconfigured', e instanceof Error ? e.message.slice(0, 200) : String(e));
  }
}

