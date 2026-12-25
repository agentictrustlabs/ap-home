// THE ESTATE'S ISSUER, PUBLISHED — spec 461 §3.3 and §5 (W4), served at the estate Home's host (O1) through the Home.
//
//   GET /issuer/did/<address>                         the issuer's did:web document, GENERATED from chain state
//   GET /issuer/status/revision                      one signature binding every list to the public revision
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
// re-signed daily by the hourly cron whether or not anything changed (S2). Only explicitly unactivated bootstrap issuers can
// create empty lists. Activated issuers require a verified projection of their private histories.
//
// The external key service inspects the entire status-list input under ES256_STATUS_SHA256.
// It rejects evidence tokens for this purpose. The publisher needs no local signing key.

import { buildIssuerDidDocument, issuerDidWeb } from '@agenticprimitives/registry-kit';
import { verifyStatusRevision, buildStatusListCredential, createStatusBitstring, encodeStatusList, issueVcJwt, verifyStatusListJwt } from '@agenticprimitives/verifiable-credentials';
import { buildStatusListToken, checkTokenStatus, createTokenStatusList } from '@agenticprimitives/privacy-credentials';
import { createAkcsEs256Signer } from '@agenticprimitives/key-custody';
import { createPublicClient, http } from 'viem';
import { classifiedSignatureVerifier } from '@ap-home/shared/classified-signature';
import {
  STATUS_LIST_VALIDITY_MS, STATUS_PURPOSES, facetLiveness, issuerDidChainView, issuerDidHost, parseEstateIssuer, parseStatusPath, statusListDue, statusListUrl,
  type EstateIssuerFacetEntry, type EstateIssuerV1, type FacetLiveness, type StatusPurpose,
} from '@ap-home/shared/estate-issuer';
import { agenticKmsConfig, type AkcsEnv } from './akcs.js';
import { currentStatusSet, REVISION_PATH, SET_KEY, type IssuerStatusSource, buildPublication, type PublicationService, type PublisherConfig, type RevisionCustody } from './issuer-status-set.js';
import { chainFor } from './chain.js';

/** A signed list as the cache holds it. */
export interface CachedStatusList { body: string; validFrom: number; validUntil: number }

/** ES256 over SHA-256(message) by a facet's key: raw 64-byte r||s. */
export interface StatusSigner { readonly alg: 'ES256'; sign(message: Uint8Array): Promise<Uint8Array>; publicJwk?(): { x: string; y: string } }

export type StatusSignerFor = (facet: EstateIssuerFacetEntry) => Promise<{ signer: StatusSigner } | { unavailable: string }>;

export interface IssuerPublishDeps {
  issuer: EstateIssuerV1;
  /** The Home's origin (`BROKER_ISS`): the DID's host, and the base of every status list URL. */
  homeOrigin: string;
  /** Which declared facets are live on chain now. */
  liveness: () => Promise<FacetLiveness[]>;
  cache: { get(url: string): Promise<CachedStatusList | null>; put(url: string, list: CachedStatusList): Promise<void> };
  signerFor: StatusSignerFor;
  /** The estate's issuer host publishes from its own clock (apps/vault/src/issuer-list-publisher.ts): this Worker then
   *  serves the bytes that host kept, and signs, reads and verifies nothing per request. */
  published?: PublishedStatus;
  /** Required for vault mode. Never synthesize a source when a binding is missing. */
  statusSource?: Pick<IssuerStatusSource, 'current'>;
  statusRevision?: PublicationService;
  now: () => number;
}

/** The vault Worker's `IssuerPublicStatus` entrypoint: one public status document by path, or a refusal. */
export interface PublishedStatus { get(path: string): Promise<Served> }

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
  if (deps.published) {
    // Public bytes from the issuer host's last scheduled publication. Its answer is passed on as it came, with the
    // short cache lifetime it names; anything else is one fixed refusal.
    try {
      const kept = await deps.published.get(path);
      if (!kept || ![200, 404, 503].includes(kept.status) || typeof kept.body !== 'string' || typeof kept.contentType !== 'string') throw Error();
      const cacheSeconds = kept.status === 200 && Number.isSafeInteger(kept.cacheSeconds) ? Math.max(0, Math.min(kept.cacheSeconds!, 300)) : 0;
      return { status: kept.status, body: kept.body, contentType: kept.contentType, cacheSeconds };
    } catch {
      return refusal(503, 'status_not_published');
    }
  }
  if (path === REVISION_PATH) {
    if (deps.issuer.statusMode !== 'vault') return refusal(404,'not_found');
    try {
      const set = await currentStatusSet(deps);
      return { status:200, body:set.revision, contentType:'application/ap-status-revision+jwt', cacheSeconds:0 };
    } catch {
      return refusal(503,'status_projection_unavailable');
    }
  }
  const p = parseStatusPath(path);
  if (!p || p.n !== 0) return refusal(404, 'not_found');
  const facet = deps.issuer.facets.find((f) => f.document.facet.keyId === p.keyId);
  if (!facet || !STATUS_PURPOSES[facet.suite].includes(p.purpose)) return refusal(404, 'not_found');
  const url = statusListUrl(deps.homeOrigin, p.keyId, p.purpose, p.n);
  const now = deps.now();
  if (deps.issuer.statusMode !== 'bootstrap') {
    try {
      const set = await currentStatusSet(deps);
      // A cache outside the issuer must never extend the lifetime of a verified head.
      return served(facet,{body:set.lists[url]!});
    } catch {
      return refusal(503,'status_projection_unavailable');
    }
  }
  if (deps.statusSource || deps.statusRevision || await hasVaultPublication(deps)) return refusal(503,'status_mode_rollback');
  const cached = await deps.cache.get(url);
  if (cached && !statusListDue(cached, now)) return served(facet, cached);
  const signed = await signStatusList(deps, facet, p.purpose, url, now);
  if ('unavailable' in signed) {
    // A list still within its 48 hours is served while the re-sign waits — it is the SAME signed list, not a fallback;
    // past its window it is never served (S2: a verifier refuses it anyway).
    if (cached && cached.validUntil > now) return served(facet, cached);
    return refusal(503, 'status_signer_unavailable', signed.unavailable);
  }
  await deps.cache.put(url, signed);
  return served(facet, signed);
}

// Defense in depth against an accidental configuration downgrade. An approved
// deployment must independently prevent rollback even after a cache wipe.
async function hasVaultPublication(deps: IssuerPublishDeps): Promise<boolean> {
  return !!await deps.cache.get(SET_KEY+'eip155:'+deps.issuer.chainId+':'+deps.issuer.agent.toLowerCase());
}

function served(facet: EstateIssuerFacetEntry, list: Pick<CachedStatusList,'body'>): Served {
  return { status: 200, body: list.body, contentType: facet.suite === 'es256-vc-jose' ? 'application/vc+jwt' : 'application/statuslist+jwt', cacheSeconds: 0 };
}

/** Install only in the private issuer publisher. Home's public runtime gets
 * this two-method service binding, never the publisher's grants or signing ports. */
export function createStatusPublisher(config: PublisherConfig, source: IssuerStatusSource, custody: RevisionCustody, mode: { together?: boolean } = {}): PublicationService {
  return {
    async publish(...args: never[]) {
      if (args.length) throw Error('publication_takes_no_input');
      return buildPublication(config,source,custody,(facet,purpose,url,at,bits) =>
        signStatusList(config,facet,purpose,url,at,bits),mode.together===true);
    },
    verifyRevision: (token,input) => custody.verifyRevision(token,input),
  };
}

const b64u = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
/** Build and sign one list (S1: ≥ 131,072 entries; S2: valid 48 hours from now). */
async function signStatusList(deps: PublisherConfig, facet: EstateIssuerFacetEntry, purpose: StatusPurpose, url: string, now: number, projection?: Uint8Array): Promise<CachedStatusList | { unavailable: string }> {
  const validFrom = now;
  const validUntil = now + STATUS_LIST_VALIDITY_MS;
  const f = facet.document.facet;
  try {
    const s = await deps.signerFor(facet);
    if ('unavailable' in s) return s;
    if (!projection && deps.issuer.statusMode !== 'bootstrap') return { unavailable:'status projection unavailable' };
    if (purpose === 'token') {
      const list = projection ?? createTokenStatusList();
      const body = await buildStatusListToken({
        uri: url, keyId: f.keyId, list, issuedAt: Math.floor(validFrom / 1000), expiresAt: Math.floor(validUntil / 1000), ttl: 3600,
        sign: async (input) => b64u(await s.signer.sign(input)),
      });
      // Check the complete signed document with its pinned facet. The index
      // is only a probe for the suite verifier, unrelated to a holder slot.
      if (projection && !(await checkTokenStatus({idx:0,uri:url},body,{facet:f,nowSeconds:validFrom/1000})).ok)
        return { unavailable:'status list signature refused' };
      return { body, validFrom, validUntil };
    }
    const bits = projection ?? createStatusBitstring();
    const issuerDid = issuerDidWeb(issuerDidHost(deps.homeOrigin), deps.issuer.agent);
    const credential = buildStatusListCredential({ issuerDid, listId: url, purpose, encodedList: await encodeStatusList(bits), validFrom: new Date(validFrom).toISOString(), validUntil: new Date(validUntil).toISOString() });
    const method = { ...f, subjectAgent:f.subjectAgent as `0x${string}` };
    const body = await issueVcJwt(credential,{ facet:method, signer:s.signer });
    if (projection && !(await verifyStatusListJwt(body,{
      facet:method, kid:issuerDid+'#'+f.keyId, issuerDid, listUrl:url, nowMs:validFrom,
    })).ok) return { unavailable:'status list signature refused' };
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
  // The issuer host's own clock signs: nothing is signed from this Worker's cron.
  if (deps.published) return out;
  if (deps.issuer.statusMode !== 'bootstrap') {
    try {
      const set = await currentStatusSet(deps);
      out.signed = set.signed;
    } catch {
      out.unavailable.push({ url:deps.homeOrigin+'/status',reason:'status_projection_unavailable' });
    }
    return out;
  }
  if (deps.statusSource || deps.statusRevision || await hasVaultPublication(deps)) {
    out.unavailable.push({ url:deps.homeOrigin+'/status',reason:'status_mode_rollback' });
    return out;
  }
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
  /** The issuer caller's token (bound only to status signing for the two issuing keys). */
  AKCS_ISSUER_TOKEN?: string;
  OPS?: D1Database;
  // Private service bindings, never configured by a public request or a list URL.
  ISSUER_PUBLICATION_PINS?: string;
  ISSUER_PUBLICATION?: PublicationService & Pick<IssuerStatusSource, 'current'>;
  ISSUER_STATUS_VAULT?: Pick<IssuerStatusSource, 'current'>;
  ISSUER_STATUS_REVISION?: PublicationService;
  /** The vault Worker's `IssuerPublicStatus` entrypoint (service binding). With it, this Worker needs no status
   *  caller token and no publication host: it conflicts with every other status binding above. */
  ISSUER_PUBLISHED?: PublishedStatus;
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
      if (url.startsWith(SET_KEY)) {
        const write = await db.prepare(`INSERT INTO issuer_status_lists (url,body,valid_from,valid_until) VALUES (?,?,?,?)
          ON CONFLICT(url) DO UPDATE SET body=excluded.body,valid_from=excluded.valid_from,valid_until=excluded.valid_until
          WHERE json_extract(excluded.body,'$.sequence') > json_extract(issuer_status_lists.body,'$.sequence')
          OR (json_extract(excluded.body,'$.sequence') = json_extract(issuer_status_lists.body,'$.sequence')
            AND json_extract(excluded.body,'$.inventoryDigest') = json_extract(issuer_status_lists.body,'$.inventoryDigest')
            AND excluded.valid_from >= issuer_status_lists.valid_from)`).bind(url,list.body,list.validFrom,list.validUntil).run();
        if (write.meta.changes !== 1) throw Error('status_set_conflict');
        return;
      }
      await db.prepare('INSERT OR REPLACE INTO issuer_status_lists (url, body, valid_from, valid_until) VALUES (?, ?, ?, ?)').bind(url, list.body, list.validFrom, list.validUntil).run();
    },
  };
}

/** The deps from this deployment's settings; null when the estate has no issuer (every route then answers 404). */
export function issuerPublishDeps(env: IssuerPublishEnv, statusSource?: Pick<IssuerStatusSource, 'current'>): IssuerPublishDeps | null {
  const issuer = parseEstateIssuer(env.ISSUER);
  if (!issuer) return null;
  const publication = env.ISSUER_PUBLICATION;
  const published = env.ISSUER_PUBLISHED;
  if (published && (issuer.statusMode !== 'vault' || publication || statusSource || env.ISSUER_PUBLICATION_PINS || env.ISSUER_STATUS_VAULT ||
      env.ISSUER_STATUS_REVISION || env.AKCS_ISSUER_TOKEN)) throw Error('conflicting_publication_bindings');
  if (publication && (issuer.statusMode !== 'vault' || statusSource || env.ISSUER_STATUS_VAULT ||
      env.ISSUER_STATUS_REVISION || env.AKCS_ISSUER_TOKEN)) throw Error('conflicting_publication_bindings');
  if (!!publication!==!!env.ISSUER_PUBLICATION_PINS) throw Error('publication_pin_required');
  const homeOrigin = (env.BROKER_ISS ?? '').trim();
  if (!/^https?:\/\//.test(homeOrigin)) throw new Error('ISSUER is set but BROKER_ISS (the Home origin) is not');
  if (!env.OPS) throw new Error('ISSUER is set but the OPS database is not bound');
  const client = createPublicClient({ chain: chainFor(env), transport: http(env.RPC_URL) });
  const signatures = classifiedSignatureVerifier(client as never, { usv: env.UNIVERSAL_SIGNATURE_VALIDATOR });
  let authority=env.ISSUER_STATUS_REVISION;
  if (publication) {
    const {revision,installation,service}=JSON.parse(env.ISSUER_PUBLICATION_PINS!);
    const {keyId,publicKeyJwk,akcsKeyId}=revision;
    const name=issuer.facets.find(f=>f.suite==='es256-vc-jose')?.document.facet.keyId.split(':').at(-1);
    if (!name?.endsWith('-connect-1') || keyId!=='issuer-publication:'+name ||
        service!==name.slice(0,-'-connect-1'.length)+'-issuer-publication' ||
        !/^0x[0-9a-f]{64}$/.test(installation) || !publicKeyJwk ||
        Object.keys(publicKeyJwk).sort().join(' ')!=='crv kty x y' || publicKeyJwk.kty!=='EC' || publicKeyJwk.crv!=='P-256' ||
        issuer.facets.some(f=>!f.document.facet.publicKeyJwk || f.akcsKeyId===akcsKeyId ||
          (f.document.facet.publicKeyJwk.x===publicKeyJwk.x && f.document.facet.publicKeyJwk.y===publicKeyJwk.y)))
      throw Error('invalid_publication_pin');
    // The current vault grant and the independently pinned revision must both
    // verify. A positive RPC response cannot substitute for a signature.
    authority={publish:()=>publication.publish(),async verifyRevision(token,input) {
      const valid=()=>verifyStatusRevision(token,{...input,keyId,publicKeyJwk,nowSeconds:Math.floor(Date.now()/1000)});
      return await valid() && await publication.verifyRevision(token,input)===true && await valid();
    }};
  }
  return {
    // Invoked on the bound service so Cloudflare RPC keeps its receiver.
    ...(published ? { published: { get: (path: string) => published.get(path) } } : {}),
    issuer, homeOrigin, statusSource:publication ?? statusSource ?? env.ISSUER_STATUS_VAULT,
    statusRevision:authority,
    liveness: () => facetLiveness(issuer, { client: client as never, signatures, nowMs: Date.now() }),
    cache: d1StatusCache(env.OPS),
    signerFor: async (facet) => {
      if (issuer.statusMode !== 'bootstrap') return { unavailable:'use the private status publisher' };
      if (!env.AKCS_ISSUER_TOKEN) return { unavailable: 'the issuer caller is not bound in the key vault (no AKCS_ISSUER_TOKEN) — the build\'s issuer step binds it once the key service knows ES256_STATUS_SHA256' };
      const signer = await createAkcsEs256Signer(agenticKmsConfig({ ...env, AKCS_TOKEN: env.AKCS_ISSUER_TOKEN }), { keyId: facet.akcsKeyId, signingPurpose: 'ES256_STATUS_SHA256' });
      const jwk = signer.publicJwk();
      const want = facet.document.facet.publicKeyJwk as { x?: string; y?: string } | undefined;
      if (jwk.x !== want?.x || jwk.y !== want?.y) return { unavailable: `the key vault's key ${facet.akcsKeyId} is not the facet's key` };
      return { signer };
    },
    now: () => Date.now(),
  };
}

/** One route's answer as a Response. */
export function asResponse(s: Served): Response {
  return new Response(s.body, { status: s.status, headers: { 'content-type': s.contentType, 'access-control-allow-origin': '*', ...(s.cacheSeconds ? { 'cache-control': `public, max-age=${s.cacheSeconds}` } : { 'cache-control': 'no-store' }) } });
}

/** For the routes: the deps, or the answer when there are none (no issuer) or they are misconfigured. */
export function issuerDepsOr(env: IssuerPublishEnv, statusSource?: Pick<IssuerStatusSource, 'current'>): IssuerPublishDeps | Served {
  try {
    return issuerPublishDeps(env,statusSource) ?? refusal(404, 'not_found', 'this estate has no issuer yet');
  } catch (e) {
    return refusal(503, 'issuer_misconfigured', e instanceof Error ? e.message.slice(0, 200) : String(e));
  }
}
