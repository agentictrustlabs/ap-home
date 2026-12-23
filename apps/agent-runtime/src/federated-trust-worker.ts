// Home selects the approved public profile and the relying estate supplies the
// independent readers. No caller-supplied target or signing capability enters this Worker.
import { createFederatedTrust, type FederatedTrustOptions } from './federated-trust.js';
import type { HomeIssuerProfile } from './federated-offers.js';
import type { BadgeType } from './federated-credentials.js';

type Readers = FederatedTrustOptions['readers'];
type Publication = FederatedTrustOptions['publication'];

export interface TrustWorkerEnv {
  CHAIN_ID: string;
  FEDERATED_CREDENTIALS_PROFILE: string;
  FEDERATED_TRUST_PINS: string;
  TRUST_FACETS: Pick<Readers, 'resolveFacet'>;
  TRUST_GRANTS: Pick<Readers, 'resolveProtectedRole'>;
  TRUST_OWNERS?: Pick<Readers, 'verifyOwner'>;
  TRUST_HEADS: Pick<Publication, 'current'>;
  TRUST_PUBLICATIONS: Pick<Publication, 'read'>;
  TRUST_REVISIONS: Pick<Publication, 'verifyStatusRevision'>;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('invalid_trust_release');
}

function fields(value: unknown, required: string[], optional: string[] = []) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => required.includes(k) || optional.includes(k)));
}

function publicKey(jwk: Record<string, unknown> | undefined, keyId: string) {
  fields(jwk, ['kty', 'crv', 'x', 'y'], ['kid', 'alg', 'use', 'key_ops', 'ext']);
  check(jwk && (jwk.kid === undefined || jwk.kid === keyId) &&
    (jwk.alg === undefined || jwk.alg === 'ES256') && (jwk.use === undefined || jwk.use === 'sig') &&
    (jwk.ext === undefined || typeof jwk.ext === 'boolean') &&
    (jwk.key_ops === undefined || (Array.isArray(jwk.key_ops) && jwk.key_ops.length === 1 && jwk.key_ops[0] === 'verify')));
}

// Restrict the serialized configuration to Studio's public Home profile. The
// underlying reader additionally checks DID/account, key coordinates, digests,
// suite binding and distinct issuer-controlled list locations.
function profile(type: BadgeType, p: HomeIssuerProfile, pin: Publication['pins']['EmailVerified']) {
  fields(p, ['account', 'did', 'typeId', 'context', 'keyId', 'publicKeyJwk', 'pins',
    'rootDigest', 'frameworkDigest', 'lifetimeSeconds', 'revocationList', 'suspensionList']);
  fields(p.pins, ['definitionDigest', 'policyDigest']);
  fields(p.context, ['holder', 'credentialProfile', 'definitionDigest', 'policyDigest',
    type === 'EmailVerified' ? 'mailboxVerified' : 'epoch'], ['name', 'mailboxVerified', 'epoch']);
  for (const [term, uri] of Object.entries(p.context)) {
    const u = new URL(uri);
    check(u.protocol === 'https:' && u.href === uri && !u.username && !u.password && !u.search &&
      (u.hash ? u.hash === '#' + term : u.pathname.endsWith('/' + term)));
  }
  const id = new URL(p.typeId);
  check(id.protocol === 'https:' && id.href === p.typeId && !id.username && !id.password && !id.search &&
    new RegExp('[/#]' + type + '(?:Credential)?(?:/v?[1-9][0-9]*)?$').test(id.pathname + id.hash) &&
    Number.isSafeInteger(p.lifetimeSeconds) && p.lifetimeSeconds > 0 &&
    Number.isSafeInteger(p.lifetimeSeconds * 1000) &&
    new URL(p.revocationList).pathname.split('/').includes('revocation') &&
    new URL(p.suspensionList).pathname.split('/').includes('suspension'));
  publicKey(p.publicKeyJwk, p.keyId);
  fields(pin, ['keyId', 'publicKeyJwk', 'tokenList', 'tokenFacet']);
  publicKey(pin.publicKeyJwk, pin.keyId);
  const facet = pin.tokenFacet;
  fields(facet, ['type', 'subjectAgent', 'suite', 'keyId', 'publicKeyJwk', 'validFrom'], ['credentialTypes', 'validUntil']);
  publicKey(facet.publicKeyJwk, facet.keyId);
  check(typeof facet.validFrom === 'string' && Number.isFinite(Date.parse(facet.validFrom)) &&
    (facet.validUntil === undefined || (typeof facet.validUntil === 'string' && Date.parse(facet.validUntil) > Date.parse(facet.validFrom))) &&
    (facet.credentialTypes === undefined || (Array.isArray(facet.credentialTypes) &&
      facet.credentialTypes.length === 1 && facet.credentialTypes[0] === p.typeId)));
}

export function createTrustWorker(env: TrustWorkerEnv, now: () => number = Date.now) {
  check(typeof env.CHAIN_ID === 'string' && /^[1-9][0-9]*$/.test(env.CHAIN_ID));
  const release: Pick<FederatedTrustOptions,'audience'|'profiles'> = JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE);
  const pins: Publication['pins'] = JSON.parse(env.FEDERATED_TRUST_PINS);
  fields(release, ['audience', 'profiles']);
  const { audience, profiles } = release;
  fields(profiles, ['EmailVerified'], ['NameRegistered']);
  const paired = Object.hasOwn(profiles, 'NameRegistered');
  fields(pins, paired ? ['EmailVerified', 'NameRegistered'] : ['EmailVerified']);
  const ports = [env.TRUST_FACETS, env.TRUST_GRANTS, env.TRUST_HEADS, env.TRUST_PUBLICATIONS, env.TRUST_REVISIONS];
  const roles = paired ? [...ports, env.TRUST_OWNERS] : ports;
  check(new Set(roles).size === roles.length &&
    typeof env.TRUST_FACETS?.resolveFacet === 'function' && typeof env.TRUST_GRANTS?.resolveProtectedRole === 'function' &&
    typeof env.TRUST_HEADS?.current === 'function' && typeof env.TRUST_PUBLICATIONS?.read === 'function' &&
    typeof env.TRUST_REVISIONS?.verifyStatusRevision === 'function' &&
    (paired ? typeof env.TRUST_OWNERS?.verifyOwner === 'function' : env.TRUST_OWNERS === undefined));

  const email = profiles.EmailVerified;
  profile('EmailVerified', email, pins.EmailVerified);
  const expectedDigests = [email.pins.definitionDigest, email.pins.policyDigest, email.rootDigest, email.frameworkDigest];
  check(!email.account.endsWith(':' + audience));
  if (paired) {
    const name = profiles.NameRegistered;
    check(name && pins.NameRegistered);
    profile('NameRegistered', name, pins.NameRegistered);
    check(!name.account.endsWith(':' + audience) && name.frameworkDigest === email.frameworkDigest &&
      name.account.split(':')[1] === email.account.split(':')[1]);
    expectedDigests.push(name.pins.definitionDigest, name.pins.policyDigest, name.rootDigest);
  }
  check(new Set(expectedDigests).size === expectedDigests.length);
  // Invoke each method on its bound service so Cloudflare RPC retains its receiver.
  return createFederatedTrust({
    audience, profiles, holderChainId: Number(env.CHAIN_ID), now,
    readers: {
      resolveFacet: (keyId, context) => env.TRUST_FACETS.resolveFacet(keyId, context),
      resolveProtectedRole: (type, query) => env.TRUST_GRANTS.resolveProtectedRole(type, query),
      verifyOwner: async input => {
        check(paired && env.TRUST_OWNERS);
        return env.TRUST_OWNERS.verifyOwner(input);
      },
    },
    publication: {
      pins,
      current: (type, expected) => env.TRUST_HEADS.current(type, expected),
      read: (type, sequence) => env.TRUST_PUBLICATIONS.read(type, sequence),
      verifyStatusRevision: (token, expected) => env.TRUST_REVISIONS.verifyStatusRevision(token, expected),
    },
  });
}

export default {
  async fetch(request: Request, env: TrustWorkerEnv) {
    try { return await createTrustWorker(env).fetch(request); }
    catch {
      return Response.json({ state: 'unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
    }
  },
};
