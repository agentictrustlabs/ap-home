// The estate's pinned verifier. A credential cannot supply its own DID, origin,
// schema, policy, trust root or RPC. The current reader checks a signed, final
// publication revision before returning each raw Bitstring Status List JWT.
import {
  bitstringStatusEntries, credentialDigestOf, parseIssuerDidWeb, verifyVcJwt,
  type VcJwtFacetResolver,
} from '@agenticprimitives/verifiable-credentials';
import type { BadgeType, Expectation, Offer, Standing } from './federated-credentials';

type Hex = `0x${string}`;
type Pins = { definitionDigest: Hex; policyDigest: Hex };
export interface HomeIssuerProfile {
  account: string; did: string; keyId: string; publicKeyJwk: Record<string, unknown>;
  typeId: string; context: Record<string, string>; pins: Pins;
  rootDigest: Hex; frameworkDigest: Hex; lifetimeSeconds: number;
  revocationList: string; suspensionList: string;
}
interface GrantQuery extends Pins {
  subject: string; role: 'issuer'; now: number; frameworkDigest: Hex; rootDigest: Hex;
  purpose: string; audience: string; assurance: string; selectors: string[];
  maxRetentionSeconds: 0; onwardSharing: false;
}
export interface VerifiedStatusPair {
  revocation: string;
  suspension: string;
  freshUntil: number;
}
export interface HomeOfferReaders {
  resolveFacet: VcJwtFacetResolver;
  fetchStatusList(url: string): Promise<string | VerifiedStatusPair>;
  resolveProtectedRole(type: BadgeType, query: GrantQuery): Promise<
    { decision: 'match'; leafDigest: Hex; checkedAt: number; freshUntil: number; path: readonly { subject: string; role: string }[] }
    | { decision: 'deny' | 'indeterminate' }>;
  /** Re-read the operation's exact finalized registrar event, actual owner, epoch and holder binding
   * using Core verifyNameRegistration. A resolver target or same-address match never suffices. */
  verifyOwner(request: { subject: string; name: string; operationId: string; epoch: number; nowSeconds: number }): Promise<boolean>;
}
// Mailbox verification is independently deployable. Adding naming must
// never be implied by the presence of the federation email issuer.
export type IssuerProfiles<T> = { EmailVerified: T; NameRegistered?: T };
export interface HomeVerifierOptions extends HomeOfferReaders {
  profiles: IssuerProfiles<HomeIssuerProfile>; now?: () => number;
}
const hash = (s: string) => /^0x[a-f0-9]{64}$/.test(s) && !/^0x0{64}$/.test(s);
const account = (s: string) => /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(s) && !/:0x0{40}$/.test(s);
const canonicalTime = (s: unknown): s is string => typeof s === 'string' && new Date(s).toISOString() === s;

export function createHomeOfferVerifier(opts: HomeVerifierOptions) {
  const profiles = structuredClone(opts.profiles);
  const now = opts.now ?? Date.now;
  return async (offer: Offer, expected: Expectation): Promise<Standing> => {
    try {
      const { type, subject, offerRef, audience, name, operationId } = structuredClone(expected);
      const { credential } = offer;
      const p = profiles[type];
      if (!p) return 'unknown';
      const issuer = parseIssuerDidWeb(p.did);
      if (offer.type !== type || offer.format !== 'vc+jwt' || typeof credential !== 'string' || credential.length > 48_000 ||
          !issuer || !account(p.account) || !p.account.endsWith(':' + issuer.address) ||
          !account(subject) || !/^0x[a-f0-9]{40}$/.test(audience) ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(offerRef) ||
          ![p.pins.definitionDigest, p.pins.policyDigest, p.rootDigest, p.frameworkDigest].every(hash) ||
          !Number.isSafeInteger(p.lifetimeSeconds) || p.lifetimeSeconds < 1 || p.revocationList === p.suspensionList ||
          [p.revocationList, p.suspensionList].some(url => {
            const u = new URL(url);
            return u.origin !== 'https://' + issuer.host || u.href !== url || u.username || u.password || u.hash || u.search;
          })) return 'unknown';
      let last = 0;
      const clock = () => {
        const at = now();
        if (!Number.isSafeInteger(at) || at < last) throw Error('invalid clock');
        last = at;
        return at;
      };
      const nowMs = clock();
      let statusUntil = Infinity;
      // Confine paired reads to this one verification. Core still checks each
      // signed list against its own URL, purpose and index, in either order.
      let first: { url:string; read:ReturnType<HomeOfferReaders['fetchStatusList']> } | undefined;
      // Pin again at both ports. This also protects products still consuming a
      // Core version preceding the expectedIssuerDid argument.
      const verifyOptions = {
        expectedIssuerDid: p.did, nowMs,
        resolveFacet: (async (keyId, context) => {
          if (context.issuerDid !== p.did || keyId !== p.keyId || context.issuerAddress !== issuer.address)
            return { ok: false, reason: 'issuer_binding_invalid' };
          const resolved = await opts.resolveFacet(keyId, context);
          if (!resolved.ok) return resolved;
          const key = resolved.facet.publicKeyJwk;
          if (!key || 'd' in key || key.kty !== 'EC' || key.crv !== 'P-256' ||
              key.x !== p.publicKeyJwk.x || key.y !== p.publicKeyJwk.y ||
              !resolved.facet.credentialTypes?.includes(p.typeId)) return { ok: false, reason: 'issuer_binding_invalid' };
          return resolved;
        }) satisfies VcJwtFacetResolver,
        fetchStatusList: async (url: string) => {
          if (url !== p.revocationList && url !== p.suspensionList) throw new Error('untrusted status list');
          first ??= {url, read:opts.fetchStatusList(url)};
          const read = await first.read;
          if (typeof read === 'string') {
            const jwt = first.url === url ? read : await opts.fetchStatusList(url);
            if (typeof jwt !== 'string') throw Error('status reader changed');
            return jwt;
          }
          const at = clock();
          if (!Number.isSafeInteger(read.freshUntil) ||
              read.freshUntil * 1000 <= at || read.freshUntil > Math.floor(at / 1000) + 300 ||
              [read.revocation, read.suspension].some(jwt => typeof jwt !== 'string' || !jwt || jwt.length > 524000))
            throw Error('invalid status projection');
          statusUntil = read.freshUntil * 1000;
          return url === p.revocationList ? read.revocation : read.suspension;
        },
      };
      let r = await verifyVcJwt(credential, verifyOptions);
      // A newly published list can start after Core captured its timestamp.
      // Only retry a time-window failure, using the same bounded pair. Core
      // independently rechecks the facet, signatures and list validity.
      if (!r.valid && r.reason === 'status_list_expired' && Number.isFinite(statusUntil)) {
        const at = clock();
        if (at <= nowMs || at >= statusUntil) return 'unknown';
        r = await verifyVcJwt(credential, {...verifyOptions, nowMs:at});
      }
      if (!r.valid) return r.reason === 'credential_suspended' ? 'suspended' : r.reason === 'credential_revoked' ? 'revoked' : 'unknown';
      if (!r.statusChecked || r.status !== 'valid' || r.issuerDid !== p.did || r.keyId !== p.keyId) return 'unknown';
      const { validFrom, validUntil, credentialSubject, credentialStatus } = r.credential;
      if (!canonicalTime(validFrom) || !canonicalTime(validUntil) || Date.parse(validFrom) > nowMs ||
          Date.parse(validUntil) <= nowMs || Date.parse(validUntil) - Date.parse(validFrom) > p.lifetimeSeconds * 1000 ||
          !Array.isArray(credentialStatus)) return 'unknown';
      const email = type === 'EmailVerified';
      const epoch = (credentialSubject as { epoch?: number }).epoch;
      if (!email && (!name || !operationId || !hash(operationId) || !Number.isSafeInteger(epoch) || epoch! < 0)) return 'unknown';
      const exact = {
        '@context': ['https://www.w3.org/ns/credentials/v2', p.context],
        id: 'urn:uuid:' + offerRef, type: ['VerifiableCredential', p.typeId], issuer: p.did,
        holder: subject, validFrom, validUntil,
        credentialSubject: email ? { mailboxVerified: true } : { name, epoch },
        credentialProfile: p.pins,
        credentialStatus: bitstringStatusEntries({ index: Number(credentialStatus[0]?.statusListIndex),
          revocationList: p.revocationList, suspensionList: p.suspensionList }),
      };
      if (r.credentialDigest !== credentialDigestOf(exact)) return 'unknown';
      // Publication can outlast a grant request's freshness window. Start
      // each independent authorization with a fresh, non-decreasing timestamp.
      const deadline = Math.min(statusUntil, Date.parse(validUntil));
      const grantAt = clock();
      if (grantAt >= deadline) return 'unknown';
      const nowSeconds = Math.floor(grantAt / 1000);
      const grant = await opts.resolveProtectedRole(type, {
        role: 'issuer', subject: p.account, rootDigest: p.rootDigest, frameworkDigest: p.frameworkDigest,
        ...p.pins, purpose: email ? 'email.connect' : 'name.register', audience,
        selectors: email ? ['mailboxVerified'] : ['name', 'epoch'], maxRetentionSeconds: 0, onwardSharing: false,
        assurance: email ? 'independent-mailbox-control' : 'finalized-registry-ownership', now: nowSeconds,
      });
      if (grant.decision !== 'match' || !hash(grant.leafDigest) || grant.checkedAt !== nowSeconds ||
          !Number.isSafeInteger(grant.freshUntil) || grant.freshUntil <= nowSeconds ||
          grant.path.length < 2 || grant.path.at(-1)?.role !== 'issuer' || grant.path.at(-1)?.subject !== p.account) return 'unknown';
      const expires = Math.min(deadline, grant.freshUntil * 1000);
      const ownerAt = clock();
      if (ownerAt >= expires) return 'unknown';
      if (!email && await opts.verifyOwner({ subject, name: name!, operationId: operationId!, epoch: epoch!,
        nowSeconds:Math.floor(ownerAt / 1000) }) !== true) return 'unknown';
      return clock() < expires ? 'valid' : 'unknown';
    } catch { return 'unknown'; }
  };
}
