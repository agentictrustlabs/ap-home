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
  // The naming station's own readers (ap-federation spec 464 §4). Each station's
  // readers answer for that station alone, so a paired installation binds a
  // second set. All five are required when paired and forbidden otherwise.
  TRUST_NAME_FACETS?: Pick<Readers, 'resolveFacet'>;
  TRUST_NAME_GRANTS?: Pick<Readers, 'resolveProtectedRole'>;
  TRUST_NAME_HEADS?: Pick<Publication, 'current'>;
  TRUST_NAME_PUBLICATIONS?: Pick<Publication, 'read'>;
  TRUST_NAME_REVISIONS?: Pick<Publication, 'verifyStatusRevision'>;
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
function profile(type: BadgeType, p: HomeIssuerProfile, pin: NonNullable<Publication['pins']['EmailVerified']>, sibling?: Pick<HomeIssuerProfile, 'typeId'>) {
  fields(p, ['account', 'did', 'typeId', 'context', 'keyId', 'publicKeyJwk', 'pins',
    'rootDigest', 'frameworkDigest', 'lifetimeSeconds', 'revocationList', 'suspensionList']);
  fields(p.pins, ['definitionDigest', 'policyDigest']);
  check(type === 'EmailVerified' || type === 'NameRegistered' || type === 'EstateMember');
  // A member credential claims the estate and its origin and nothing else.
  if (type === 'EstateMember') fields(p.context, ['holder', 'credentialProfile', 'definitionDigest', 'policyDigest', 'estate', 'origin']);
  else fields(p.context, ['holder', 'credentialProfile', 'definitionDigest', 'policyDigest',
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
    // One issuer key serves the naming type and the member type, so their one
    // shared facet may list exactly those two. Every other facet lists its own.
    (facet.credentialTypes === undefined || (Array.isArray(facet.credentialTypes) &&
      ((facet.credentialTypes.length === 1 && facet.credentialTypes[0] === p.typeId) ||
       (sibling !== undefined && sibling.typeId !== p.typeId && facet.credentialTypes.length === 2 &&
        facet.credentialTypes.includes(p.typeId) && facet.credentialTypes.includes(sibling.typeId))))));
}

export function createTrustWorker(env: TrustWorkerEnv, now: () => number = Date.now) {
  check(typeof env.CHAIN_ID === 'string' && /^[1-9][0-9]*$/.test(env.CHAIN_ID));
  const release: Pick<FederatedTrustOptions,'audience'|'profiles'> = JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE);
  const pins: Publication['pins'] = JSON.parse(env.FEDERATED_TRUST_PINS);
  fields(release, ['audience', 'profiles']);
  const { audience, profiles } = release;
  const namesOnly = !Object.hasOwn(profiles, 'EmailVerified');
  if (namesOnly) fields(profiles, ['NameRegistered']);
  else fields(profiles, ['EmailVerified'], ['NameRegistered', 'EstateMember']);
  const paired = Object.hasOwn(profiles, 'NameRegistered');
  // The member type exists only beside the naming type, whose issuer it shares.
  const joined = Object.hasOwn(profiles, 'EstateMember');
  check(!joined || paired);
  fields(pins, namesOnly ? ['NameRegistered'] : [...(paired ? ['EmailVerified', 'NameRegistered'] : ['EmailVerified']), ...(joined ? ['EstateMember'] : [])]);
  const ports = [env.TRUST_FACETS, env.TRUST_GRANTS, env.TRUST_HEADS, env.TRUST_PUBLICATIONS, env.TRUST_REVISIONS];
  const named = [env.TRUST_NAME_FACETS, env.TRUST_NAME_GRANTS, env.TRUST_NAME_HEADS, env.TRUST_NAME_PUBLICATIONS, env.TRUST_NAME_REVISIONS];
  const roles = namesOnly ? [...named, env.TRUST_OWNERS] : paired ? [...ports, ...named, env.TRUST_OWNERS] : ports;
  check(paired
    ? typeof env.TRUST_NAME_FACETS?.resolveFacet === 'function' && typeof env.TRUST_NAME_GRANTS?.resolveProtectedRole === 'function' &&
      typeof env.TRUST_NAME_HEADS?.current === 'function' && typeof env.TRUST_NAME_PUBLICATIONS?.read === 'function' &&
      typeof env.TRUST_NAME_REVISIONS?.verifyStatusRevision === 'function'
    : named.every(port => port === undefined));
  check(new Set(roles).size === roles.length &&
    (namesOnly ? ports.every(port => port === undefined) :
    typeof env.TRUST_FACETS?.resolveFacet === 'function' && typeof env.TRUST_GRANTS?.resolveProtectedRole === 'function' &&
    typeof env.TRUST_HEADS?.current === 'function' && typeof env.TRUST_PUBLICATIONS?.read === 'function' &&
    typeof env.TRUST_REVISIONS?.verifyStatusRevision === 'function') &&
    (paired ? typeof env.TRUST_OWNERS?.verifyOwner === 'function' : env.TRUST_OWNERS === undefined));

  const email = profiles.EmailVerified;
  const expectedDigests: string[] = [];
  if (!namesOnly) {
    check(email && pins.EmailVerified);
    profile('EmailVerified', email, pins.EmailVerified);
    expectedDigests.push(email.pins.definitionDigest, email.pins.policyDigest, email.rootDigest, email.frameworkDigest);
    check(!email.account.endsWith(':' + audience));
  }
  if (paired) {
    const name = profiles.NameRegistered;
    check(name && pins.NameRegistered);
    // The Commons publisher signs one list for these two types, even on Homes that
    // issue membership locally. Pin the sibling ID without granting it any actions.
    const shared = namesOnly && name.typeId === 'https://names.agenticprimitives.net/credentials/NameRegistered/1'
      ? { typeId: 'https://names.agenticprimitives.net/credentials/EstateMember/1' } : undefined;
    profile('NameRegistered', name, pins.NameRegistered, joined ? profiles.EstateMember : shared);
    check(!name.account.endsWith(':' + audience));
    if (namesOnly) expectedDigests.push(name.frameworkDigest);
    else check(email && name.frameworkDigest === email.frameworkDigest &&
      name.account.split(':')[1] === email.account.split(':')[1]);
    expectedDigests.push(name.pins.definitionDigest, name.pins.policyDigest, name.rootDigest);
    if (joined) {
      const member = profiles.EstateMember, pin = pins.EstateMember, namePin = pins.NameRegistered;
      check(member && pin);
      profile('EstateMember', member, pin, name);
      // Same issuer account, DID, key, lists and publication as the naming
      // type. Its own definition, policy and root. The reader checks this again.
      check(member.account === name.account && member.did === name.did && member.keyId === name.keyId &&
        member.publicKeyJwk.x === name.publicKeyJwk.x && member.publicKeyJwk.y === name.publicKeyJwk.y &&
        member.revocationList === name.revocationList && member.suspensionList === name.suspensionList &&
        member.frameworkDigest === name.frameworkDigest && member.typeId !== name.typeId && member.typeId !== email?.typeId &&
        JSON.stringify(pin) === JSON.stringify(namePin));
      expectedDigests.push(member.pins.definitionDigest, member.pins.policyDigest, member.rootDigest);
    }
  }
  check(new Set(expectedDigests).size === expectedDigests.length);
  // The station is chosen from this installation's approved profiles, never
  // from a caller's value: a call that names neither approved issuer is refused.
  const name = paired ? profiles.NameRegistered! : undefined;
  check(!name || !email || (name.did !== email.did && name.account !== email.account));
  const naming = (type: BadgeType) => {
    check((type === 'EmailVerified' && !namesOnly) || (type === 'NameRegistered' && paired) || (type === 'EstateMember' && joined));
    return type !== 'EmailVerified';
  };
  // The naming station publishes one status set for both of its types and
  // answers for it under its own station type.
  const station = (type: BadgeType): BadgeType => naming(type) ? 'NameRegistered' : type;
  const namingIssuer = (value: string, email_: string | undefined, name_?: string) => {
    check((email_ !== undefined && value === email_) || (name_ !== undefined && value === name_));
    return value !== email_;
  };
  // Invoke each method on its bound service so Cloudflare RPC retains its receiver.
  return createFederatedTrust({
    audience, profiles, holderChainId: Number(env.CHAIN_ID), now,
    readers: {
      resolveFacet: (keyId, context) => namingIssuer(context.issuerDid, email?.did, name?.did)
        ? env.TRUST_NAME_FACETS!.resolveFacet(keyId, context) : env.TRUST_FACETS.resolveFacet(keyId, context),
      resolveProtectedRole: (type, query) => naming(type)
        ? env.TRUST_NAME_GRANTS!.resolveProtectedRole(type, query) : env.TRUST_GRANTS.resolveProtectedRole(type, query),
      verifyOwner: async input => {
        check(paired && env.TRUST_OWNERS);
        return env.TRUST_OWNERS.verifyOwner(input);
      },
    },
    publication: {
      pins,
      current: (type, expected) => naming(type)
        ? env.TRUST_NAME_HEADS!.current(station(type), expected) : env.TRUST_HEADS.current(type, expected),
      read: (type, sequence) => naming(type)
        ? env.TRUST_NAME_PUBLICATIONS!.read(station(type), sequence) : env.TRUST_PUBLICATIONS.read(type, sequence),
      verifyStatusRevision: (token, expected) => namingIssuer(expected.issuer, email?.account, name?.account)
        ? env.TRUST_NAME_REVISIONS!.verifyStatusRevision(token, expected) : env.TRUST_REVISIONS.verifyStatusRevision(token, expected),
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
