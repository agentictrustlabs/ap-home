// THE ESTATE ISSUER'S BUILD STEPS, the plans (docs/runbooks/connect-credential-acts.md "Builder steps"). Pure: every
// function here takes values and returns what a step would stage, bind or ask. Nothing in this file reads a file,
// opens a socket, runs a command or holds a secret. run.mts binds each plan to the build's own tools.
//
// The steps are separately runnable (`run.mts --only <step>`); none is part of the one-click list (plan.mts), so an
// estate that does not issue is built exactly as before. Each is idempotent and reads before it writes. They work for
// a town from a signed descriptor as for one with a committed profile: every chain value comes from the build's own
// resolved town (`resolveTown()`), the estate's generated settings and the operator's public pins file, never from a
// default town.
//
//   issuer-vault-key  the issuer agent's vault key binding: its storage, scoped to its own status, publication and
//                     issuance records (scripts/lib/issuer-vault-key.mts)
//   issuer-types      the issuer's two facets name every credential type the estate issues (three for the JOSE facet)
//   issuer-host       status mode `vault`, the vault and runtime bindings, the callers' tokens, both Workers deployed;
//                     it prints the estate station's two configuration entries for the operator's host
//   issuer-enrol      enrolment at sequence 1, through the issuer host's own `enrol()`
//   issuer-founded    the founding credential check
//
// ONE DESIGN (docs/runbooks/connect-credential-acts.md "Where each signature is made"):
//   issue         runtime → authority Worker → approver Worker → the estate station's authority (operator's host, 8791)
//   publication   the vault's clock → the estate station's publication process (operator's host, 8799)
//   sender        the runtime's private entrypoint `IssuerSender`
// The estate's issuing keys, list keys and revision key are in the estate's tenant `<estate>-issuer-v1` on the
// ISOLATED key-service listener, made by the operator and reached only from the operator's host. No build step makes
// a key or a caller for them, and no Worker holds a key-service token for them.
import { estateIssuerCredentialTypes } from '../../apps/shared/src/estate-issuer-names.ts';

export const ESTATE_ISSUER_STEPS = ['issuer-vault-key', 'issuer-types', 'issuer-host', 'issuer-enrol', 'issuer-founded'] as const;
export type EstateIssuerStep = (typeof ESTATE_ISSUER_STEPS)[number];

/** What each step changes outside this checkout. The builder prints this before it does anything (`--dry-run`), and
 *  the operator reads it to know what a step touches on ground shared with other estates. */
export const ESTATE_ISSUER_STEP_EFFECTS: Record<EstateIssuerStep, { reads: string; changes: string }> = {
  'issuer-vault-key': { reads: 'the estate vault\'s own answer for the issuer agent (`/custody/vault-key/is-bound`)',
    changes: 'when the issuer agent has no current binding that covers its records: ONE envelope key for the issuer agent in the estate\'s tenant of the shared key service (made by the vault under its own caller, after the agent\'s custodian proves control), and ONE binding row in the estate vault, scoped to `vault:credential.status:*`, `vault:credential.publication:*` and `vault:credential.issued:*`, read and write, for 90 days. Two signatures by the agent\'s custodian through the key service. Nothing on the chain, no Worker deployed, no setting changed. Otherwise nothing.' },
  'issuer-types': { reads: 'the declared issuer and the facets live on the town chain',
    changes: 'when a facet lacks a type name: the issuer agent signs and anchors the corrected facet on the town chain (two operations through the key service), the runtime\'s ISSUER setting and one runtime deploy. Otherwise nothing.' },
  'issuer-host': { reads: 'the estate\'s generated Worker settings and the operator\'s public pins',
    changes: 'this estate\'s blocks in the generated vault and runtime settings; Worker secrets on this estate\'s vault and runtime (tokens minted here; no key-service token); the private Worker `<id>-membership-trust` (its settings file and one deploy; it holds no secret and binds the town\'s accreditation resolver); one deploy of the vault and of the runtime. It prints the two entries the OPERATOR installs on the operator\'s host for the estate station\'s publication process. Nothing on the chain, nothing in another estate, nothing in a key service.' },
  'issuer-enrol': { reads: 'the town chain (the issuer agent\'s profile at the resolver and whether the status predicate is an active term of the town\'s ontology registry), then the issuer host\'s status',
    changes: 'ONE transaction on the town chain from the issuer agent (the status commitment for the empty head, sponsored by the town\'s paymaster) and the journal record in the issuer\'s vault. Repeating it sends nothing once enrolled.' },
  'issuer-founded': { reads: 'the issuer host\'s status', changes: 'nothing.' },
};

const ADDRESS = /^0x(?!0{40}$)[0-9a-f]{40}$/;
const HEX32 = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const SERVICE = /^[a-z0-9-]{1,63}$/;
function need(ok: unknown, why: string): asserts ok { if (!ok) throw Error(why); }
const httpsOrigin = (u: unknown): u is string => { try { return typeof u === 'string' && u.startsWith('https://') && new URL(u).origin === u; } catch { return false; } };

// ── issuer-types ──────────────────────────────────────────────────────────────────────────────────────────

interface DeclaredIssuer { statusMode?: string; agent?: string; chainId?: number; facets?: { suite: string; akcsKeyId?: string; document: { facet: { keyId?: string; credentialTypes?: readonly string[]; publicKeyJwk?: Record<string, unknown> } } }[] }

/** The suites whose declared facet does not name exactly the estate's credential types. Empty: nothing to do. */
export function facetTypesWork(issuer: DeclaredIssuer | null | undefined, homeOrigin: string): string[] {
  const all = estateIssuerCredentialTypes(homeOrigin);
  const suites = Object.keys(all) as (keyof typeof all)[];
  if (!issuer?.facets) return [...suites];
  return suites.filter((suite) => {
    const have = issuer.facets!.find((f) => f.suite === suite)?.document.facet.credentialTypes;
    const want = all[suite];
    return !have || have.length !== want.length || want.some((t, i) => have[i] !== t);
  });
}

// ── the operator's public pins ────────────────────────────────────────────────────────────────────────────

/**
 * What only the operator knows, all public: who observes, where the other operator's readers are, which predicate
 * the town registered for status, the town's accreditation of this estate, and the names of the town's private
 * Workers. A file the operator writes (`ESTATE_ISSUER_PINS_FILE`); the builder never guesses one of these.
 */
export interface OperatorIssuerPins {
  observerId: string;
  commonsEpoch: string;
  /** Needed only for a town with no signed descriptor; a descriptor town's epoch is in its descriptor. */
  townEpoch?: string;
  predicate: string;
  accreditation: { uid: string; chainId: number };
  rootDigest: string;
  commonsFinalityUrl: string;
  observerUrl: string;
  townFinalityService: string;
  accreditationService: string;
  /** SHA-256 of the independent approver's token for the issuer host, when the approver Worker is installed by a
   *  ceremony of its own. Absent, the build mints that token into the estate's custody file (`issuer-host`) and
   *  `issuance-workers` installs it on the approver Worker. */
  approverSha256?: string;
  /**
   * The estate station's publication process on the operator's host (loopback 8799), all public:
   *   vpcServiceId   the Workers VPC service that reaches it;
   *   evidence       the isolated listener's `[revision_evidence]` issuer and audience;
   *   keys           the estate's three status keys in its tenant `<estate>-issuer-v1` on the isolated listener, as
   *                  the operator made them: each one's id there and its public key. The two list keys are the
   *                  issuer's two facet keys, so they must be the ones the declared facets name.
   */
  publication: { vpcServiceId?: string; evidence: { issuer: string; audience: string }; keys: Record<'es256-vc-jose' | 'es256-sd-jwt' | 'revision', StatusKeyPin> };
  /**
   * THE DIRECT ARRANGEMENT (estate-direct-signing.mts), all public. With this block the estate's signer Worker asks
   * the SHARED key service itself, and then:
   *   tenantId          the tenant THERE that holds the estate's three status keys (`publication.keys` are its keys);
   *   release           the release signer: ONE process on the operator's host for every estate on this key
   *                     service. `vpcServiceId` is the shared private network service to it; `evidence` and
   *                     `revision` are its two managed keys (address, the host identity that may use it, public half);
   *   `issuance.evidence` and `publication.evidence` name the shared key service's `[authority_evidence]` and
   *                     `[revision_evidence]` issuer and audience, which are the release signer's two authorities;
   *   accreditors       when this estate's signer also signs accreditor status lists: their tenant, the hourly
   *                     ceiling, the entries, the key purposes its caller may use and each status Worker's token digest.
   * The two VPC service ids are then needed only to move the estate back to the station.
   */
  direct?: { tenantId: string; release: { vpcServiceId: string; evidence: ManagedKeyPin; revision: ManagedKeyPin };
    accreditors?: { tenant: string; maxPerHour: number; entries: { account: string; keyId: string; role: string }[]; purposes: string[]; callerSha256: string[] } };
  periodMs?: number;
  tickMs?: number;
  /** The issue path (estate-issuance-steps.mts `IssuanceOperatorPins`): the VPC service of the estate station's
   *  authority, the isolated listener's issuance evidence issuer and audience, and what `issuer-pins` prints. */
  issuance?: import('./estate-issuance-steps.mts').IssuanceOperatorPins;
  /** The mailbox challenge: the sender address on a zone this account sends from, and optionally a brand and an audience. */
  mailbox?: { emailFrom: string; brand?: string; audience?: string };
  /** The town's finality reader over HTTPS, for the operator host's `chain.finalityUrl`. Printed, never used by a Worker. */
  townFinalityUrl?: string;
  /** The paths in this file whose values are stand-ins the operator has not supplied yet. A real run refuses a file
   *  that names any; a dry run prints them. */
  placeholders?: string[];
}
export interface StatusKeyPin { akcsKeyId: string; publicKeyJwk: { kty: string; crv: string; x: string; y: string } }
const OPERATOR_OPTIONAL = ['approverSha256', 'direct', 'issuance', 'mailbox', 'periodMs', 'placeholders', 'tickMs', 'townEpoch', 'townFinalityUrl'];
const OPERATOR_KEYS = ['accreditation', 'accreditationService', 'commonsEpoch', 'commonsFinalityUrl', 'observerId', 'observerUrl', 'predicate', 'publication', 'rootDigest', 'townFinalityService'];
export interface ManagedKeyPin { keyUrl: string; clientId: string; publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string } }
const managedKey = (m: ManagedKeyPin | undefined) => !!m && Object.keys(m).sort().join() === 'clientId,keyUrl,publicKeyJwk' &&
  /^https:\/\/[a-z][a-z0-9-]{1,22}[a-z0-9]\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}\/[a-f0-9]{32}$/.test(m.keyUrl) && UUID.test(m.clientId) &&
  statusKey({ akcsKeyId: 'managed', publicKeyJwk: m.publicKeyJwk });
const statusKey = (k: StatusKeyPin | undefined) => !!k && Object.keys(k).sort().join() === 'akcsKeyId,publicKeyJwk' && /^[\w.:-]{1,200}$/.test(k.akcsKeyId) &&
  Object.keys(k.publicKeyJwk ?? {}).sort().join() === 'crv,kty,x,y' && k.publicKeyJwk.kty === 'EC' && k.publicKeyJwk.crv === 'P-256' && [k.publicKeyJwk.x, k.publicKeyJwk.y].every((c) => /^[\w-]{43}$/.test(c));

export function parseOperatorIssuerPins(text: string): OperatorIssuerPins {
  let p: OperatorIssuerPins;
  try { p = JSON.parse(text) as OperatorIssuerPins; } catch { throw Error('the operator\'s issuer pins are not JSON'); }
  const keys = Object.keys(p ?? {}).filter((k) => !OPERATOR_OPTIONAL.includes(k)).sort();
  need(keys.join() === OPERATOR_KEYS.join(), 'the operator\'s issuer pins must name exactly: ' + OPERATOR_KEYS.join(', ') + ' (and optionally ' + OPERATOR_OPTIONAL.join(', ') + ')');
  need(/^eip155:[1-9][0-9]*:0x(?!0{40}$)[0-9a-f]{40}$/.test(p.observerId), 'observerId is an eip155 account in lower case');
  need([p.commonsEpoch, ...(p.townEpoch === undefined ? [] : [p.townEpoch])].every((e) => typeof e === 'string' && !!e && e.length <= 128), 'an epoch is a short string');
  need(HEX32.test(p.predicate) && HEX32.test(p.rootDigest) && HEX32.test(p.accreditation?.uid) && Number.isSafeInteger(p.accreditation.chainId) && p.accreditation.chainId > 0 &&
    Object.keys(p.accreditation).sort().join() === 'chainId,uid', 'predicate, rootDigest and accreditation.uid are 32-byte hex');
  need(httpsOrigin(p.commonsFinalityUrl) && httpsOrigin(p.observerUrl) && p.commonsFinalityUrl !== p.observerUrl, 'the two reader addresses are distinct https origins');
  need(SERVICE.test(p.townFinalityService) && SERVICE.test(p.accreditationService) && p.townFinalityService !== p.accreditationService, 'the two town services are distinct Worker names');
  need(p.approverSha256 === undefined || SHA.test(p.approverSha256), 'approverSha256 is a SHA-256 in hex');
  const is = p.issuance;
  const dr = p.direct;
  need(dr === undefined || (Object.keys(dr).every((k) => ['accreditors', 'release', 'tenantId'].includes(k)) && /^[a-z][a-z0-9-]{1,62}$/.test(dr.tenantId) &&
    !!dr.release && Object.keys(dr.release).sort().join() === 'evidence,revision,vpcServiceId' && UUID.test(dr.release.vpcServiceId) && managedKey(dr.release.evidence) && managedKey(dr.release.revision) &&
    dr.release.evidence.keyUrl !== dr.release.revision.keyUrl && dr.release.evidence.publicKeyJwk.x !== dr.release.revision.publicKeyJwk.x &&
    (dr.accreditors === undefined || (Object.keys(dr.accreditors).sort().join() === 'callerSha256,entries,maxPerHour,purposes,tenant' && /^[a-z][a-z0-9-]{1,62}$/.test(dr.accreditors.tenant) &&
      dr.accreditors.tenant !== dr.tenantId && Number.isSafeInteger(dr.accreditors.maxPerHour) && dr.accreditors.maxPerHour >= 1 && dr.accreditors.maxPerHour <= 60 &&
      Array.isArray(dr.accreditors.entries) && dr.accreditors.entries.length >= 1 && dr.accreditors.entries.length <= 8 &&
      Array.isArray(dr.accreditors.purposes) && dr.accreditors.purposes.length >= 1 && dr.accreditors.purposes.every((x) => /^issuer-key:[A-Za-z0-9_.:-]{1,189}$/.test(x)) &&
      Array.isArray(dr.accreditors.callerSha256) && dr.accreditors.callerSha256.length >= 1 && dr.accreditors.callerSha256.every((x) => SHA.test(x)) && new Set(dr.accreditors.callerSha256).size === dr.accreditors.callerSha256.length))),
    'direct names the tenant at the shared key service and the release signer (release: vpcServiceId and two distinct managed keys, evidence and revision), and optionally accreditors: tenant, maxPerHour, entries, purposes, callerSha256');
  need(is === undefined || (Object.keys(is).every((k) => ['actor', 'baseUrl', 'evidence', 'issuerCallerSha256', 'vpcServiceId'].includes(k)) && (UUID.test(is.vpcServiceId ?? '') || (!!dr && is.vpcServiceId === undefined)) &&
    is.evidence && Object.keys(is.evidence).every((k) => ['audience', 'issuer', 'managed'].includes(k)) && httpsOrigin(is.evidence.issuer) && /^[A-Za-z0-9._:-]{1,160}$/.test(is.evidence.audience) &&
    (is.evidence.managed === undefined || (Object.keys(is.evidence.managed).sort().join() === 'clientId,keyUrl,publicKeyJwk' && typeof is.evidence.managed.keyUrl === 'string' && typeof is.evidence.managed.clientId === 'string' &&
      statusKey({ akcsKeyId: 'managed', publicKeyJwk: is.evidence.managed.publicKeyJwk }))) &&
    (is.baseUrl === undefined || httpsOrigin(is.baseUrl)) && (is.actor === undefined || ADDRESS.test(is.actor)) && (is.issuerCallerSha256 === undefined || SHA.test(is.issuerCallerSha256))),
    'issuance names the VPC service id of the estate station\'s authority and the isolated listener\'s issuance evidence issuer and audience (and optionally baseUrl, evidence.managed, actor in lower case, issuerCallerSha256)');
  need(p.mailbox === undefined || (Object.keys(p.mailbox).every((k) => ['audience', 'brand', 'emailFrom'].includes(k)) && /^[^\s@"']+@[a-z0-9.-]+\.[a-z]{2,}$/.test(p.mailbox.emailFrom)), 'mailbox names emailFrom (and optionally brand, audience)');
  need(p.townFinalityUrl === undefined || httpsOrigin(p.townFinalityUrl), 'townFinalityUrl is an https origin');
  need(p.placeholders === undefined || (Array.isArray(p.placeholders) && p.placeholders.every((x) => typeof x === 'string' && /^[\w.-]{1,80}$/.test(x))), 'placeholders is a list of paths');
  const pub = p.publication;
  need(pub && (Object.keys(pub).sort().join() === 'evidence,keys,vpcServiceId' ? UUID.test(pub.vpcServiceId ?? '') : !!dr && Object.keys(pub).sort().join() === 'evidence,keys') &&
    pub.evidence && Object.keys(pub.evidence).sort().join() === 'audience,issuer' && httpsOrigin(pub.evidence.issuer) && /^[A-Za-z0-9._:-]{1,128}$/.test(pub.evidence.audience),
    'publication names the VPC service id of the estate station\'s publication process and the isolated listener\'s revision evidence issuer and audience');
  need(pub.keys && Object.keys(pub.keys).sort().join() === 'es256-sd-jwt,es256-vc-jose,revision' && Object.values(pub.keys).every(statusKey) &&
    new Set(Object.values(pub.keys).map((k) => k.akcsKeyId)).size === 3 && new Set(Object.values(pub.keys).map((k) => k.publicKeyJwk.x)).size === 3,
    'publication.keys names three distinct status keys on the isolated listener (es256-vc-jose, es256-sd-jwt, revision), each with akcsKeyId and publicKeyJwk');
  return p;
}

// ── issuer-host ───────────────────────────────────────────────────────────────────────────────────────────

/** The tokens the step mints, by where each one's SHA-256 is pinned. Only digests appear in a plan. */
export interface IssuerTokenDigests {
  /** runtime → issuer host (the runtime's `ESTATE_MEMBERSHIP_ISSUER_TOKEN`). */
  callerSha256: string;
  /** operator → issuer host (kept in the estate's custody file). */
  operatorSha256: string;
  /** issuer host → the runtime's sender (the vault's `ISSUER_SENDER_TOKEN`). */
  senderSha256: string;
  /** issuer host → the estate station's publication process (the vault's `ESTATE_PUBLICATION_TOKEN`). */
  publicationSha256: string;
  /** approver Worker → issuer host, when the build mints that token (the operator's pins name no `approverSha256`). */
  approverSha256?: string;
}

export interface IssuerHostFacts {
  estate: string;
  estateName: string;
  homeOrigin: string;
  chainId: number;
  /** A descriptor town's deployment epoch; undefined for a town with a committed profile. */
  descriptorEpoch?: string;
  /** From the estate's generated runtime settings: the town's profile resolver and EntryPoint. */
  resolver: string;
  entryPoint: string;
  /** The declared issuer (`ap.estate-issuer.v1`), as the `issuer` step published it. */
  issuer: DeclaredIssuer;
  operator: OperatorIssuerPins;
  tokens: IssuerTokenDigests;
  vault: string;
  runtime: string;
  /** The estate's signer Worker, when the estate is on the direct arrangement (its issuance record says so). The
   *  vault's publisher binding is then a service binding to it and never the station's VPC service. */
  signerService?: string;
}

/**
 * Everything the `issuer-host` step stages, from facts. It returns the vault's pins (`ESTATE_ISSUER_HOST`), the
 * runtime sender's pins (`ISSUER_SENDER`), the issuer record in status mode `vault`, the inputs of the two staging
 * functions (estate-membership.mts), and the two entries the OPERATOR installs on the operator's host for the estate
 * station's publication process (`station`). The builder never installs them and never reaches that host.
 */
export function issuerHostPlan(f: IssuerHostFacts) {
  need(ID.test(f.estate) && !!f.estateName && httpsOrigin(f.homeOrigin) && Number.isSafeInteger(f.chainId) && f.chainId > 0, 'invalid estate facts');
  const resolver = String(f.resolver).toLowerCase(), entryPoint = String(f.entryPoint).toLowerCase();
  need(ADDRESS.test(resolver) && ADDRESS.test(entryPoint), 'the estate\'s runtime settings lack PROFILE_RESOLVER or ENTRY_POINT');
  const townEpoch = f.descriptorEpoch ?? f.operator.townEpoch;
  need(typeof townEpoch === 'string' && !!townEpoch, 'no town epoch: a descriptor town carries it, any other town\'s operator pins it (townEpoch)');
  const agent = String(f.issuer?.agent).toLowerCase();
  const jose = f.issuer?.facets?.find((x) => x.suite === 'es256-vc-jose'), sdJwt = f.issuer?.facets?.find((x) => x.suite === 'es256-sd-jwt');
  need(ADDRESS.test(agent) && f.issuer.chainId === f.chainId && f.issuer.facets?.length === 2 && jose?.akcsKeyId && sdJwt?.akcsKeyId &&
    jose.document.facet.keyId && sdJwt.document.facet.keyId && jose.document.facet.publicKeyJwk, 'the issuer is not declared yet: run the issuer step first');
  need(!facetTypesWork(f.issuer, f.homeOrigin).length, 'the issuer\'s facets do not name every credential type: run issuer-types first');
  const approverSha256 = f.operator.approverSha256 ?? f.tokens.approverSha256;
  need(approverSha256 !== undefined, 'no approver token digest: the operator pins name none and the build minted none');
  const digests = [f.tokens.callerSha256, f.tokens.operatorSha256, f.tokens.senderSha256, f.tokens.publicationSha256, approverSha256];
  need(digests.every((d) => SHA.test(d)) && new Set(digests).size === 5, 'distinct token digests are required');
  // The declared facets must be over the operator's keys on the isolated listener: the only place a list is signed.
  const keys = f.operator.publication.keys;
  const same = (facet: typeof jose, pin: StatusKeyPin) => facet!.akcsKeyId === pin.akcsKeyId &&
    (facet!.document.facet.publicKeyJwk as { x?: string; y?: string } | undefined)?.x === pin.publicKeyJwk.x && (facet!.document.facet.publicKeyJwk as { y?: string }).y === pin.publicKeyJwk.y;
  need(same(jose, keys['es256-vc-jose']) && same(sdJwt, keys['es256-sd-jwt']),
    'the declared facets are not over the operator\'s keys on the isolated listener (publication.keys): the issuer must be declared from those keys before it can publish');
  const revision = { keyId: 'issuer-publication:' + jose!.document.facet.keyId!.split(':').at(-1), publicKeyJwk: keys.revision.publicKeyJwk };
  // One arrangement: the signer Worker when the estate's record says direct, otherwise the station's VPC service.
  need(f.signerService === undefined ? UUID.test(f.operator.publication.vpcServiceId ?? '') : SERVICE.test(f.signerService) && !!f.operator.direct,
    f.signerService === undefined ? 'the operator\'s pins lack the VPC service id of the estate station\'s publication process (publication.vpcServiceId), and the estate is not on the direct arrangement'
      : 'the estate is on the direct arrangement and the operator\'s pins have no direct block');
  const publisherRoute = f.signerService === undefined ? { publicationVpcServiceId: f.operator.publication.vpcServiceId! } : { signerService: f.signerService };
  // The tenant that holds the three status keys: on the isolated listener `<estate>-issuer-v1`; on the direct
  // arrangement the one the operator's pins name at the shared key service.
  const tenantId = f.signerService === undefined ? f.estate + '-issuer-v1' : f.operator.direct!.tenantId;
  need(SERVICE.test(f.vault) && SERVICE.test(f.runtime) && new Set([f.vault, f.runtime, f.operator.townFinalityService, f.operator.accreditationService]).size === 4, 'the Worker names must be distinct');
  const { kty, crv, x, y } = jose!.document.facet.publicKeyJwk as { kty: string; crv: string; x: string; y: string };
  const facets = [jose!.document.facet.keyId!, sdJwt!.document.facet.keyId!] as const;

  const hostPins = {
    estate: f.estate, estateName: f.estateName, homeOrigin: f.homeOrigin, chainId: f.chainId, issuer: agent,
    keyId: facets[0], akcsKeyId: jose!.akcsKeyId!, facets: [...facets], publicKeyJwk: { kty, crv, x, y },
    resolver, predicate: f.operator.predicate, entryPoint, observerId: f.operator.observerId, townEpoch, commonsEpoch: f.operator.commonsEpoch,
    callerSha256: f.tokens.callerSha256, approverSha256, operatorSha256: f.tokens.operatorSha256,
    accreditation: { uid: f.operator.accreditation.uid, chainId: f.operator.accreditation.chainId }, rootDigest: f.operator.rootDigest,
    ...(f.operator.periodMs === undefined ? {} : { periodMs: f.operator.periodMs }), ...(f.operator.tickMs === undefined ? {} : { tickMs: f.operator.tickMs }),
  };
  const senderPins = { issuer: agent, chainId: f.chainId, resolver, predicate: f.operator.predicate, entryPoint, townEpoch, callerSha256: f.tokens.senderSha256 };
  const record = { ...f.issuer, statusMode: 'vault' };
  return {
    hostPins, senderPins, record,
    /** `stageIssuerHost` on the vault's generated settings. */
    vault: { estate: f.estate, pins: hostPins, townFinalityService: f.operator.townFinalityService, commonsFinalityUrl: f.operator.commonsFinalityUrl,
      observerUrl: f.operator.observerUrl, accreditationService: f.operator.accreditationService, senderService: f.runtime, vaultService: f.vault, senderEntrypoint: 'IssuerSender',
      publisher: { record, revision, ...publisherRoute } },
    /** `stageIssuerRuntime` and `stageMembershipBindings` on the runtime's generated settings. */
    runtime: { estate: f.estate, estateName: hostPins.estateName, senderPins, townFinalityService: f.operator.townFinalityService, vault: f.vault, published: true },
    /**
     * For the operator's host (`$ESTATE_PUBLICATION_POLICY_DIR`, default /etc/ap-estate-publication), the estate station's publication
     * process (apps/agent-runtime/src/evidence/estate-publication-server.ts, loopback 8799):
     *   publication            the `pins` and `keys` of `publication.json`. The operator adds `baseUrl`, `managed`,
     *                          `workload`, `chain` and, if it signs accreditor lists, `accreditors`.
     *   publicationCaller      this estate's vault as one entry of `publication-callers.json`, less its validity
     *                          window, which the operator sets.
     */
    station: {
      publication: {
        pins: { estate: f.estate, issuer: 'eip155:' + f.chainId + ':' + agent, homeOrigin: f.homeOrigin, lists: [...facets], tenantId,
          keyId: keys.revision.akcsKeyId, publicationKeyId: revision.keyId, evidence: { issuer: f.operator.publication.evidence.issuer, audience: f.operator.publication.evidence.audience },
          chainId: f.chainId, townEpoch, resolver, predicate: f.operator.predicate,
          // One scheduled publication an hour, and one for each urgent suspension or revocation: a person waits for those.
          maxPerHour: 60 },
        keys: { lists: [keys['es256-vc-jose'], keys['es256-sd-jwt']], revision: { publicKeyJwk: keys.revision.publicKeyJwk } },
      },
      publicationCaller: { role: 'publication', tokenHash: f.tokens.publicationSha256 },
    },
    /** Worker secrets by Worker. Names only. */
    secrets: {
      vault: ['ISSUER_SENDER_TOKEN', 'ESTATE_PUBLICATION_TOKEN', 'COMMONS_RPC_URL'],
      runtime: ['ESTATE_MEMBERSHIP_ISSUER_TOKEN'],
    },
  };
}
export type IssuerHostPlan = ReturnType<typeof issuerHostPlan>;

// ── issuer-enrol · issuer-founded · the operator command ──────────────────────────────────────────────────

export type OperatorAct = 'read' | 'enrol';
/** The operator's call: the estate runtime's relay to the issuer host (apps/agent-runtime/src/estate-issuer-operator.ts). */
export function operatorRequest(runtimeOrigin: string, act: OperatorAct, token: string): { url: string; init: { method: 'POST'; headers: Record<string, string>; body: string } } {
  need(httpsOrigin(runtimeOrigin), 'the runtime\'s address is an https origin');
  need(act === 'read' || act === 'enrol', 'the operator command is read or enrol');
  need(/^[\w-]{43,128}$/.test(token), 'no operator token: the issuer-host step keeps it in the estate\'s custody file');
  return { url: runtimeOrigin + '/ops/estate-issuer/' + (act === 'read' ? 'status' : 'enrol'), init: { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' } };
}

type Outcome = { state: 'done' | 'waiting' | 'failed'; detail: string };
interface IssuerStatus { issuer?: { enrolled?: boolean; founded?: boolean; sequence?: number | null }; clock?: { lastError?: string | null; lastTick?: { state?: string } | null } | null; lists?: { state?: string; error?: string; sequence?: number } | null }

/** What `issuer-enrol` reports from the host's answer to `enrol()`. `pending` is "run the step again", never a failure. */
export function enrolOutcome(reply: { state?: string; sequence?: number } | null): Outcome {
  if (reply?.state === 'enrolled' && Number.isSafeInteger(reply.sequence)) return { state: 'done', detail: 'the issuer is enrolled; its head is sequence ' + reply.sequence };
  if (reply?.state === 'pending') return { state: 'waiting', detail: 'the enrolment commitment is not final on the town chain yet: run this step again in a minute. Nothing is sent twice.' };
  return { state: 'failed', detail: 'the issuer host refused the enrolment (is the operator token the one its pins name, and is the host deployed?)' };
}

/**
 * The founding credential check. An issuer with no credential publishes nothing, so the first publication of an
 * issuer with one member would mark that member. The estate's first resident receives the founding credential before
 * the estate is opened to others; this step only reads whether that has happened.
 */
export function foundedOutcome(status: IssuerStatus | null): Outcome {
  const issuer = status?.issuer;
  if (!issuer) return { state: 'failed', detail: 'the issuer host did not answer its status read' };
  if (!issuer.enrolled) return { state: 'waiting', detail: 'the issuer is not enrolled yet: run issuer-enrol' };
  if (!issuer.founded) return { state: 'waiting', detail: 'the issuer holds no credential yet: issue its founding credential (the estate\'s first resident connects once), then run this step again' };
  const lists = status!.lists;
  const said = lists?.state === 'failed' ? '; its lists were not published on the last tick (' + (lists.error ?? 'no reason kept') + ')' : lists ? '; lists ' + lists.state + ' for sequence ' + lists.sequence : '; this host publishes no lists';
  return { state: 'done', detail: 'enrolled at sequence ' + issuer.sequence + ' with a founding credential' + said };
}
