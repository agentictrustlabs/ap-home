// Spec 462. A private reader on the relying side. Only deployment bindings
// select the issuer, finalized registries, publisher and approved evidence.
import { parseIssuerDidWeb, verifyStatusListJwt } from '@agenticprimitives/verifiable-credentials';
import { checkTokenStatus, type IssuerKeyFacetV1 } from '@agenticprimitives/privacy-credentials';
import type { BadgeType } from './federated-credentials.js';
import { grantScope, type HomeIssuerProfile, type HomeOfferReaders, type IssuerProfiles } from './federated-offers.js';
import type { StatusRevisionInput } from './issuer-status-set.js';
import { privateCredentialService } from './private-credential-service.js';

interface PublicationPin {
  keyId: string;
  publicKeyJwk: Record<string, unknown>;
  tokenList: string;
  tokenFacet: IssuerKeyFacetV1;
}
interface Head {
  issuer: string; sequence: number; revisionDigest: string;
  checkedAt: number; freshUntil: number;
}
export interface FederatedTrustOptions {
  audience: string;
  holderChainId: number;
  profiles: IssuerProfiles<HomeIssuerProfile>;
  now?: () => number;
  // Match Core resolveProtectedRole, verifyNameRegistration and live facet
  // resolution to this installation's authoritative readers.
  readers: Omit<HomeOfferReaders, 'fetchStatusList'>;
  publication: {
    pins: IssuerProfiles<PublicationPin>;
    // Independently authenticate latest finalized publication and both active
    // publication keys. Pending, conflicting or unavailable evidence = null.
    current(type: BadgeType, expected: PublicationPin & { issuer: string }): Promise<Head | null>;
    read(type: BadgeType, sequence: number): Promise<{
      revision: string; issuedAt: number; expiresAt: number;
      lists: Record<'revocation' | 'suspension' | 'token', string>;
    }>;
    verifyStatusRevision(token: string, expected: StatusRevisionInput & {
      keyId: string; publicKeyJwk: Record<string,unknown>; nowSeconds: number;
    }): Promise<boolean>;
  };
}

const hash = (s: unknown): s is string => typeof s === 'string' && /^0x[a-f0-9]{64}$/.test(s) && !/^0x0{64}$/.test(s);
const uint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('federated_trust_refused');
}
function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}
function coordinates(jwk?: Record<string,unknown>) {
  const coord = (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x);
  requireValid(jwk && jwk.kty === 'EC' && jwk.crv === 'P-256' && !('d' in jwk) && !('k' in jwk) &&
    coord(jwk.x) && coord(jwk.y));
  return String(jwk.x) + '.' + String(jwk.y);
}

export function createFederatedTrust(options: FederatedTrustOptions) {
  const { audience, holderChainId, readers, publication, now = Date.now } = options;
  const profiles = structuredClone(options.profiles);
  const pins = structuredClone(publication.pins);
  const types: BadgeType[] = profiles.EmailVerified === undefined ? ['NameRegistered'] : profiles.NameRegistered === undefined
    ? ['EmailVerified'] : profiles.EstateMember === undefined
      ? ['EmailVerified', 'NameRegistered'] : ['EmailVerified', 'NameRegistered', 'EstateMember'];
  // The member type is issued by the naming issuer itself (spec 465 §4). It is
  // the one pair that may share an account, a key and status lists, and only
  // when every shared value is equal. Anything else stays unique per profile.
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const sharesNaming = (type: BadgeType) => {
    if (type !== 'EstateMember') return false;
    const m = profiles.EstateMember, n = profiles.NameRegistered, mp = pins.EstateMember, np = pins.NameRegistered;
    requireValid(m && n && mp && np && m.account === n.account && m.did === n.did && m.keyId === n.keyId &&
      coordinates(m.publicKeyJwk) === coordinates(n.publicKeyJwk) && m.revocationList === n.revocationList &&
      m.suspensionList === n.suspensionList && m.frameworkDigest === n.frameworkDigest &&
      mp.keyId === np.keyId && coordinates(mp.publicKeyJwk) === coordinates(np.publicKeyJwk) && mp.tokenList === np.tokenList &&
      same(mp.tokenFacet, np.tokenFacet) && m.typeId !== n.typeId &&
      !same(m.pins, n.pins) && m.pins.definitionDigest !== n.pins.definitionDigest && m.rootDigest !== n.rootDigest);
    return true;
  };
  fields(profiles, types);
  fields(pins, types);
  const urls = new Set<string>(), keys = new Set<string>(), accounts = new Set<string>(), typeIds = new Set<string>();
  requireValid(uint(holderChainId) && holderChainId > 0 && /^0x[a-f0-9]{40}$/.test(audience) && !/^0x0{40}$/.test(audience));
  for (const type of types) {
    const p = profiles[type], pin = pins[type];
    requireValid(p && pin);
    const token = pin.tokenFacet;
    const issuer = parseIssuerDidWeb(p.did);
    const shared = sharesNaming(type);
    requireValid(typeof p.typeId === 'string' && !typeIds.has(p.typeId));
    typeIds.add(p.typeId);
    requireValid(issuer && /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(p.account) &&
      p.account.endsWith(':' + issuer.address) && !/^0x0{40}$/.test(issuer.address) &&
      (shared || !accounts.has(issuer.address)) && p.typeId && token.subjectAgent === issuer.address &&
      token.type === 'IssuerKeyFacetV1' && token.suite === 'es256-sd-jwt' &&
      [p.pins.definitionDigest, p.pins.policyDigest, p.rootDigest, p.frameworkDigest].every(hash) &&
      [p.keyId, pin.keyId, token.keyId].every(k => typeof k === 'string' && /^[A-Za-z0-9._~:-]{1,512}$/.test(k)) &&
      new Set([p.keyId, pin.keyId, token.keyId]).size === 3);
    accounts.add(issuer.address);
    for (const key of [p.publicKeyJwk, pin.publicKeyJwk, token.publicKeyJwk]) {
      const id = coordinates(key);
      requireValid(shared || !keys.has(id));
      keys.add(id);
    }
    for (const url of [p.revocationList, p.suspensionList, pin.tokenList]) {
      const u = new URL(url);
      requireValid(u.origin === 'https://' + issuer.host && u.href === url &&
        !u.username && !u.password && !u.port && !u.search && !u.hash && !/[?#]/.test(url) &&
        !/^(?:localhost|[0-9.]+)$/.test(u.hostname) && u.pathname.startsWith('/status/') &&
        u.pathname !== '/status/revision' && (shared || !urls.has(url)) && !/%(?:2f|5c)/i.test(u.pathname));
      urls.add(url);
    }
  }
  function clock() {
    const ms = now();
    requireValid(uint(ms));
    return Math.floor(ms / 1000);
  }
  function recent(at: unknown): asserts at is number {
    const t = clock();
    requireValid(uint(at) && at <= t && at >= t - 30);
  }
  function context(p: HomeIssuerProfile) {
    return { issuerDid:p.did, issuerAddress:parseIssuerDidWeb(p.did)!.address, kid:p.did + '#' + p.keyId };
  }
  // `also` are the other approved types of the SAME issuer key. Each is listed
  // only when the live facet lists it, so one type's absence never hides another.
  async function liveFacet(p: HomeIssuerProfile, also: HomeIssuerProfile[] = []) {
    const c = context(p);
    const result = await readers.resolveFacet(p.keyId, c);
    requireValid(result.ok && result.facet.subjectAgent === c.issuerAddress && result.facet.keyId === p.keyId &&
      result.facet.suite === 'es256-vc-jose' && coordinates(result.facet.publicKeyJwk) === coordinates(p.publicKeyJwk) &&
      Array.isArray(result.facet.credentialTypes) && result.facet.credentialTypes.includes(p.typeId));
    const { kty, crv, x, y } = p.publicKeyJwk;
    return { subjectAgent:c.issuerAddress, keyId:p.keyId, suite:'es256-vc-jose',
      credentialTypes:[p.typeId, ...also.filter(a => a.did === p.did && a.keyId === p.keyId &&
        result.facet.credentialTypes!.includes(a.typeId)).map(a => a.typeId)], publicKeyJwk:{kty, crv, x, y} };
  }
  async function status(type: BadgeType, purpose: 'revocation' | 'suspension', paired: boolean) {
    const p = profiles[type], pin = pins[type];
    requireValid(p && pin);
    const current = async () => {
      const h = await publication.current(type, structuredClone({ ...pin, issuer:p.account }));
      const t = clock();
      requireValid(h && h.issuer === p.account && uint(h.sequence) && h.sequence > 0 &&
        typeof h.revisionDigest === 'string' && /^sha256:[0-9a-f]{64}$/.test(h.revisionDigest) &&
        uint(h.checkedAt) && h.checkedAt <= t && uint(h.freshUntil) &&
        h.freshUntil > t && h.freshUntil <= h.checkedAt + 300);
      return { ...h };
    };
    const head = await current();
    const { revision, lists, issuedAt, expiresAt } = structuredClone(await publication.read(type, head.sequence));
    requireValid(typeof revision === 'string' && revision.length <= 16384 &&
      [lists.revocation,lists.suspension,lists.token].every(s => typeof s === 'string' && s.length <= 524000) &&
      uint(issuedAt) && uint(expiresAt) && issuedAt <= clock() && expiresAt > clock());
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(revision));
    requireValid(head.revisionDigest === 'sha256:' + Array.from(new Uint8Array(digest),
      b => b.toString(16).padStart(2, '0')).join(''));
    const facet = await liveFacet(p);
    const nowSeconds = clock();
    const { kid, issuerDid } = context(p);
    const verify = (jwt: string, listUrl: string) =>
      verifyStatusListJwt(jwt, { facet, kid, issuerDid, listUrl, nowMs:nowSeconds * 1000 });
    const { keyId, publicKeyJwk, tokenList, tokenFacet } = pin;
    requireValid(Date.parse(tokenFacet.validFrom) <= nowSeconds * 1000 &&
      (tokenFacet.validUntil === undefined || Date.parse(tokenFacet.validUntil) > nowSeconds * 1000));
    requireValid(await publication.verifyStatusRevision(revision, {
      issuer:p.account, url:new URL(p.revocationList).origin + '/status/revision',
      keyId, publicKeyJwk, nowSeconds, sequence:head.sequence, issuedAt, expiresAt,
      lists:{
        revocation:{ url:p.revocationList, body:lists.revocation },
        suspension:{ url:p.suspensionList, body:lists.suspension },
        token:{ url:tokenList, body:lists.token },
      },
    }) === true);
    // Validate the token list itself. Its first slot is not this holder's status.
    const revoked = await verify(lists.revocation, p.revocationList);
    const suspended = await verify(lists.suspension, p.suspensionList);
    requireValid(revoked.ok && suspended.ok &&
      (await checkTokenStatus({idx:0, uri:tokenList}, lists.token, {facet:tokenFacet, nowSeconds})).ok);
    const latest = await current();
    // Both list signatures, the revision and both independent head reads
    // bound the lifetime of this one projection. Never cache it across offers.
    const freshUntil = Math.min(head.freshUntil, latest.freshUntil, expiresAt,
      Math.floor(Date.parse(revoked.list.validUntil) / 1000), Math.floor(Date.parse(suspended.list.validUntil) / 1000));
    requireValid(latest.sequence === head.sequence && latest.revisionDigest === head.revisionDigest && clock() < freshUntil);
    return paired ? { revocation:lists.revocation, suspension:lists.suspension, freshUntil } : { jwt:lists[purpose] };
  }

  return privateCredentialService('trust', async (path, body, headers) => {
    if (path === '/facet') {
      fields(body, ['keyId', 'context']);
      const c = body.context;
      fields(c, ['issuerDid', 'issuerAddress', 'kid']);
      const [p, ...also] = types.map(t => profiles[t]).filter(q => q?.did === c.issuerDid);
      requireValid(p);
      const expected = context(p);
      requireValid(body.keyId === p.keyId && c.kid === expected.kid && c.issuerAddress === expected.issuerAddress);
      return { ok:true, facet:await liveFacet(p, also as HomeIssuerProfile[]) };
    }
    if (path === '/status') {
      fields(body, ['url']);
      const paired = headers.get('x-ap-status-pair') === '1';
      for (const type of types) {
        if (body.url === profiles[type]?.revocationList) return status(type, 'revocation', paired);
        if (body.url === profiles[type]?.suspensionList) return status(type, 'suspension', paired);
      }
      throw Error('unapproved_list');
    }
    if (path === '/grant') {
      fields(body, ['type', 'query']);
      const { type, query } = body;
      requireValid(type === 'EmailVerified' || type === 'NameRegistered' || type === 'EstateMember');
      const p = profiles[type];
      requireValid(p && types.includes(type));
      const expected = {
        role:'issuer' as const, subject:p.account, rootDigest:p.rootDigest, frameworkDigest:p.frameworkDigest,
        definitionDigest:p.pins.definitionDigest, policyDigest:p.pins.policyDigest,
        ...grantScope(type), audience, maxRetentionSeconds:0 as const, onwardSharing:false as const,
      };
      fields(query, [...Object.keys(expected), 'now']);
      recent(query.now);
      for (const [field, value] of Object.entries(expected))
        requireValid(JSON.stringify(query[field]) === JSON.stringify(value));
      const resolve = (now: number) => readers.resolveProtectedRole(type, {...expected, now});
      const grant = await resolve(query.now);
      if (grant.decision !== 'match') return {decision:'indeterminate'};
      requireValid(grant.checkedAt === query.now && uint(grant.freshUntil) && hash(grant.leafDigest) &&
        grant.path.length >= 2 && grant.path.at(-1)?.subject === p.account && grant.path.at(-1)?.role === 'issuer');
      // Recheck if the second rolled over during the authority read.
      const t = clock();
      const live = t === query.now ? grant : await resolve(t);
      requireValid(live.decision === 'match' && live.checkedAt === t && live.leafDigest === grant.leafDigest &&
        uint(live.freshUntil));
      const freshUntil = Math.min(grant.freshUntil, live.freshUntil);
      requireValid(clock() < freshUntil);
      return { decision:'match', checkedAt:grant.checkedAt, freshUntil, leafDigest:grant.leafDigest,
        path:grant.path.map(({subject, role}) => ({subject, role})) };
    }
    requireValid(path === '/owner' && profiles.NameRegistered);
    fields(body, ['subject', 'name', 'epoch', 'operationId', 'nowSeconds']);
    const {subject, name, operationId, epoch, nowSeconds} = body;
    recent(nowSeconds);
    requireValid(typeof subject === 'string' && subject.startsWith('eip155:' + holderChainId + ':') &&
      /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(subject) && !/:0x0{40}$/.test(subject) &&
      typeof name === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(name) &&
      hash(operationId) && uint(epoch));
    const verified = await readers.verifyOwner({subject, name, operationId, epoch, nowSeconds:clock()});
    recent(nowSeconds);
    return { verified:verified === true };
  });
}
