// Spec 462 §6. A signed list is a public projection. One cache write replaces all
// three responses, and only a current independently authenticated head can select it.
import { credentialDigestOf, createStatusBitstring, setStatusBit } from '@agenticprimitives/verifiable-credentials';
import { createTokenStatusList, setTokenStatus, TOKEN_STATUS } from '@agenticprimitives/privacy-credentials';
import { STATUS_PURPOSES, statusListDue, statusListUrl, type EstateIssuerFacetEntry, type StatusPurpose } from '@ap-home/shared/estate-issuer';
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

type Sign = (facet: EstateIssuerFacetEntry, purpose: StatusPurpose, url: string, now: number,
  bits: Uint8Array) => Promise<CachedStatusList | { unavailable: string }>;

interface PublishedSet {
  sequence: number;
  inventoryDigest: string;
  cacheDigest: string;
  lists: Record<string, string>;
}

export const SET_KEY = 'issuer-status-set:';

export async function currentStatusSet(deps: IssuerPublishDeps, sign: Sign) {
  const { issuer, statusSource: source } = deps;
  if (!source || issuer.statusMode !== 'vault') throw Error('status_source_unavailable');
  const account = 'eip155:' + issuer.chainId + ':' + issuer.agent.toLowerCase();
  const readHead = async () => {
    const h = await source.current();
    if (!h || h.issuer !== account || !Number.isSafeInteger(h.sequence) || h.sequence < 1 ||
        !Number.isSafeInteger(h.count) || h.count < 0 || !/^0x[0-9a-f]{64}$/.test(h.inventoryDigest) ||
        !Number.isSafeInteger(h.freshUntilMs) || h.freshUntilMs <= deps.now()) throw Error('status_head_unavailable');
    return { ...h };
  };
  const head = await readHead();
  const key = SET_KEY + account;
  const cache = await deps.cache.get(key);
  const live = await deps.liveness();
  const facets = issuer.facets;
  if (facets.length !== 2 || new Set(facets.map(f => f.suite)).size !== 2 ||
      new Set(facets.map(f => f.document.facet.keyId)).size !== 2 ||
      facets.some(f => !live.some(l => l.live && l.keyId === f.document.facet.keyId)))
    throw Error('status_facet_unavailable');
  const routes = facets.flatMap(f => STATUS_PURPOSES[f.suite].map(purpose =>
    ({ f, purpose, url:statusListUrl(deps.homeOrigin,f.document.facet.keyId,purpose) })));
  const unchanged = async () => {
    const latest = await readHead();
    if (latest.sequence !== head.sequence || latest.inventoryDigest !== head.inventoryDigest || latest.count !== head.count)
      throw Error('status_head_changed');
  };
  // Local corruption/rotation check only. The head and facet checks above
  // remain independent of the serving cache.
  const cacheDigest = (lists: Record<string,string>) => credentialDigestOf({
    sequence:head.sequence, inventoryDigest:head.inventoryDigest, count:head.count, lists,
    facets:facets.map(f => f.document.facet),
  });
  const now = deps.now();
  if (cache) {
    const saved = JSON.parse(cache.body) as PublishedSet;
    if (!Number.isSafeInteger(saved.sequence) || saved.sequence > head.sequence ||
        (saved.sequence === head.sequence && saved.inventoryDigest !== head.inventoryDigest)) throw Error('status_head_conflict');
    if (saved.sequence === head.sequence && !statusListDue(cache, now) && cache.validFrom <= now &&
        routes.every(({url}) => typeof saved.lists?.[url] === 'string' && saved.lists[url]) &&
        saved.cacheDigest === cacheDigest(saved.lists)) {
      await unchanged();
      return { ...saved, signed:[] as string[], validFrom:cache.validFrom, validUntil:cache.validUntil };
    }
  }
  const slots = await source.restore({ ...head });
  const bits = { revocation:createStatusBitstring(), suspension:createStatusBitstring(), token:createTokenStatusList() };
  const seen = new Map(facets.map(f => [f.document.facet.keyId,new Set<number>()]));
  for (const slot of slots) {
    const facet = facets.find(f => f.document.facet.keyId === slot.list);
    const indices = seen.get(slot.list);
    if (!facet || !indices || indices.has(slot.index) || !['valid','suspended','revoked'].includes(slot.status))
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
  for (const { f,purpose,url } of routes) {
    const list = await sign(f,purpose,url,now,bits[purpose]);
    if ('unavailable' in list) throw Error('status_signer_unavailable');
    lists[url] = list.body;
    validUntil = Math.min(validUntil,list.validUntil);
  }
  const result: PublishedSet = { sequence:head.sequence, inventoryDigest:head.inventoryDigest, lists, cacheDigest:cacheDigest(lists) };
  await unchanged();
  await deps.cache.put(key,{body:JSON.stringify(result),validFrom:now,validUntil});
  await unchanged();
  return { ...result, signed:Object.keys(lists), validFrom:now, validUntil };
}
