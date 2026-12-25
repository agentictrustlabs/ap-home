// Spec 462 §6. A signed list is a public projection. One cache write replaces all
// three responses, and only a current independently authenticated head can select it.
import { credentialStatusHead, credentialDigestOf, createStatusBitstring, setStatusBit } from '@agenticprimitives/verifiable-credentials';
import { createTokenStatusList, setTokenStatus, TOKEN_STATUS } from '@agenticprimitives/privacy-credentials';
import { validIssuerInventory, STATUS_PURPOSES, statusListDue, statusListUrl, type EstateIssuerFacetEntry, type StatusPurpose } from '@ap-home/shared/estate-issuer';
import type { CachedStatusList, IssuerPublishDeps } from './issuer-publish.js';

export interface VerifiedStatusHead {
  readonly issuer: string;
  readonly sequence: number;
  readonly inventoryDigest: string;
  readonly count: number;
  readonly freshUntilMs: number;
}

export interface IssuerStatusSource {
  /** Authenticated authority and finality reader. Pending, stale or conflicting publication returns null. */
  current(): Promise<VerifiedStatusHead | null>;
  /** Project from the authorized vault, using restoreCredentialStatusSlots against that exact head. */
  restore(head: VerifiedStatusHead): Promise<readonly {
    list: string; index: number; status: 'valid' | 'suspended' | 'revoked';
  }[]>;
}

// The isolated publisher builds its own lists from the vault. The serving
// Worker never supplies bytes to sign, a signing purpose, slots or a key.
export interface StatusRevisionInput {
  issuer: string;
  url: string;
  sequence: number;
  issuedAt: number;
  expiresAt: number;
  lists: Record<StatusPurpose, { url: string; body: string }>;
}

export interface PublicationService {
  publish(): Promise<{ lists: Record<string, string>; revision: string; validFrom: number; validUntil: number }>;
  verifyRevision(token: string, input: StatusRevisionInput): Promise<boolean>;
}

// These ports remain private to the issuer's publisher, outside the serving Worker.
export interface RevisionCustody {
  authorize(head: VerifiedStatusHead): Promise<boolean>;
  issueRevision(input: StatusRevisionInput): Promise<string>;
  verifyRevision(token: string, input: StatusRevisionInput): Promise<boolean>;
}

export const REVISION_PATH = '/status/revision';

type Sign = (facet: EstateIssuerFacetEntry, purpose: StatusPurpose, url: string, now: number,
  bits: Uint8Array) => Promise<CachedStatusList | { unavailable: string }>;

interface PublishedSet {
  revision: string;
  sequence: number;
  inventoryDigest: string;
  cacheDigest: string;
  lists: Record<string, string>;
}

export const SET_KEY = 'issuer-status-set:';

export type PublisherConfig = Pick<IssuerPublishDeps, 'issuer' | 'homeOrigin' | 'liveness' | 'now' | 'signerFor'>;

async function verifiedContext(deps: Omit<PublisherConfig, 'signerFor'>, source: Pick<IssuerStatusSource, 'current'>) {
  const { issuer } = deps;
  if (issuer.statusMode !== 'vault') throw Error('status_source_unavailable');
  const account = 'eip155:' + issuer.chainId + ':' + issuer.agent.toLowerCase();
  const readHead = async () => {
    const h = await source.current();
    const now = deps.now();
    if (!Number.isSafeInteger(now) || !h || h.issuer !== account || !Number.isSafeInteger(h.sequence) || h.sequence < 1 ||
        !validIssuerInventory(h,credentialStatusHead) || !/^0x[0-9a-f]{64}$/.test(h.inventoryDigest) ||
        !Number.isSafeInteger(h.freshUntilMs) || h.freshUntilMs <= now || h.freshUntilMs > now + 300000) throw Error('status_head_unavailable');
    return { ...h };
  };
  const head = await readHead();
  const facets = issuer.facets;
  async function checkFacets() {
    const live = await deps.liveness();
    if (facets.length !== 2 || new Set(facets.map(f => f.suite)).size !== 2 ||
        new Set(facets.map(f => f.document.facet.keyId)).size !== 2 ||
        facets.some(f => !live.some(l => l.live && l.keyId === f.document.facet.keyId &&
          credentialDigestOf(l.facet) === credentialDigestOf(f.document.facet))))
      throw Error('status_facet_unavailable');
  }
  await checkFacets();
  const routes = facets.flatMap(f => STATUS_PURPOSES[f.suite].map(purpose =>
    ({ f, purpose, url:statusListUrl(deps.homeOrigin,f.document.facet.keyId,purpose) })));
  const unchanged = async (from: number, until: number) => {
    await checkFacets();
    const latest = await readHead();
    const at = deps.now();
    if (!Number.isSafeInteger(at) || at < from || at >= until || at >= head.freshUntilMs || at >= latest.freshUntilMs ||
        latest.sequence !== head.sequence || latest.inventoryDigest !== head.inventoryDigest || latest.count !== head.count)
      throw Error('status_head_changed');
  };
  const revisionInput = (lists: Record<string,string>, start: number, end: number): StatusRevisionInput => ({
    issuer:account, url:new URL(REVISION_PATH,deps.homeOrigin).href, sequence:head.sequence,
    issuedAt:start/1000, expiresAt:end/1000,
    lists:Object.fromEntries(routes.map(({purpose,url}) => [purpose,{url,body:lists[url]!}])) as StatusRevisionInput['lists'],
  });
  return { account, head, facets, routes, unchanged, revisionInput };
}

// Only install the result of this factory on the private publication service.
// No data from an HTTP request can select a head, list or issuer here.
// `together`: the three lists are asked for at once, for a custody that signs a whole publication in one request
// (issuer-publication-remote.ts). Each list is still checked by `sign` before it is kept.
export async function buildPublication(deps: PublisherConfig, source: IssuerStatusSource, custody: RevisionCustody, sign: Sign, together = false) {
  const { head, facets, routes, unchanged, revisionInput } = await verifiedContext(deps, source);
  const requireGrant = async () => {
    if (await custody.authorize({ ...head }) !== true) throw Error('status_signing_denied');
  };
  await requireGrant();
  const now = Math.floor(deps.now()/1000)*1000;
  const slots = await source.restore({ ...head });
  const bits = { revocation:createStatusBitstring(), suspension:createStatusBitstring(), token:createTokenStatusList() };
  const seen = new Map(facets.map(f => [f.document.facet.keyId,new Set<number>()]));
  for (const slot of slots) {
    const facet = facets.find(f => f.document.facet.keyId === slot.list);
    const indices = seen.get(slot.list);
    if (!facet || !indices || !Number.isSafeInteger(slot.index) || slot.index < 0 || indices.has(slot.index) || !['valid','suspended','revoked'].includes(slot.status))
      throw Error('invalid_status_slot');
    indices.add(slot.index);
    if (facet.suite === 'es256-vc-jose') {
      setStatusBit(bits.revocation,slot.index,slot.status === 'revoked');
      setStatusBit(bits.suspension,slot.index,slot.status === 'suspended');
    } else {
      setTokenStatus(bits.token,slot.index,slot.status === 'revoked' ? TOKEN_STATUS.INVALID :
        slot.status === 'suspended' ? TOKEN_STATUS.SUSPENDED : TOKEN_STATUS.VALID);
    }
  }
  // This pilot requires one slot per credential on each of the two issuer facets.
  if ([...seen.values()].some(indices => indices.size !== head.count)) throw Error('incomplete_status_projection');
  const lists: Record<string,string> = {};
  let validUntil = Number.MAX_SAFE_INTEGER;
  const one = async ({ f,purpose,url }: typeof routes[number]) => {
    await requireGrant();
    const list = await sign(f,purpose,url,now,bits[purpose]);
    if ('unavailable' in list) {
      // The reason is the signer's own text and stays in the operator's log; the caller gets the fixed word.
      console.warn(JSON.stringify({ kind: 'status_signer_unavailable', purpose, reason: String(list.unavailable).slice(0, 240) }));
      throw Error('status_signer_unavailable');
    }
    return { url, list };
  };
  const made = [];
  if (together) made.push(...await Promise.all(routes.map(one)));
  else for (const route of routes) made.push(await one(route));
  for (const { url,list } of made) {
    lists[url] = list.body;
    validUntil = Math.min(validUntil,list.validUntil);
  }
  await unchanged(now,validUntil);
  await requireGrant();
  const revision = await custody.issueRevision(revisionInput(lists,now,validUntil));
  await unchanged(now,validUntil);
  await requireGrant();
  return { lists, revision, validFrom:now, validUntil };
}

export async function currentStatusSet(deps: IssuerPublishDeps) {
  const { statusSource: source, statusRevision: authority } = deps;
  if (!source || !authority) throw Error('status_source_unavailable');
  const { account, head, routes, facets, unchanged, revisionInput } = await verifiedContext(deps, source);
  const key = SET_KEY + account;
  const cache = await deps.cache.get(key);
  const checkRevision = async (token: string, input: StatusRevisionInput) => {
    const nowSeconds = Math.floor(deps.now()/1000);
    if (!Number.isSafeInteger(nowSeconds) || !Number.isSafeInteger(input.issuedAt) || !Number.isSafeInteger(input.expiresAt) ||
        input.issuedAt > nowSeconds || input.expiresAt <= nowSeconds || input.expiresAt-input.issuedAt > 48*3600 ||
        typeof token !== 'string' || !token || token.length > 32768 ||
        await authority.verifyRevision(token,input) !== true) throw Error('status_revision_refused');
  };
  // Local corruption/rotation check only. The head and facet checks above
  // remain independent of the serving cache.
  const cacheDigest = (lists: Record<string,string>, revision: string) => credentialDigestOf({
    revision,
    sequence:head.sequence, inventoryDigest:head.inventoryDigest, count:head.count, lists,
    facets:facets.map(f => f.document.facet),
  });
  const now = Math.floor(deps.now()/1000)*1000;
  if (cache) {
    const saved = JSON.parse(cache.body) as PublishedSet;
    if (!Number.isSafeInteger(saved.sequence) || saved.sequence > head.sequence ||
        (saved.sequence === head.sequence && saved.inventoryDigest !== head.inventoryDigest)) throw Error('status_head_conflict');
    if (saved.sequence === head.sequence && !statusListDue(cache, now) && cache.validFrom <= now &&
        routes.every(({url}) => typeof saved.lists?.[url] === 'string' && saved.lists[url]) &&
        typeof saved.revision === 'string' && saved.cacheDigest === cacheDigest(saved.lists,saved.revision)) {
      await checkRevision(saved.revision,revisionInput(saved.lists,cache.validFrom,cache.validUntil));
      await unchanged(cache.validFrom,cache.validUntil);
      return { ...saved, signed:[] as string[], validFrom:cache.validFrom, validUntil:cache.validUntil };
    }
  }
  const { lists, revision, validFrom, validUntil } = await authority.publish();
  if (Object.keys(lists).length !== routes.length ||
      routes.some(({url}) => !Object.hasOwn(lists,url) || typeof lists[url] !== 'string' || !lists[url]))
    throw Error('incomplete_publication');
  await checkRevision(revision,revisionInput(lists,validFrom,validUntil));
  const result: PublishedSet = {
    sequence:head.sequence, inventoryDigest:head.inventoryDigest, lists, revision, cacheDigest:cacheDigest(lists,revision),
  };
  await unchanged(validFrom,validUntil);
  await deps.cache.put(key,{body:JSON.stringify(result),validFrom,validUntil});
  await unchanged(validFrom,validUntil);
  return { ...result, signed:Object.keys(lists), validFrom, validUntil };
}
