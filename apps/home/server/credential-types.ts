// Spec 461 §6. The release authority and exact catalog commitment come from deployment.
// Only public resources travel here. Neither a request nor a credential can supply a key or a URL to fetch.
import { jcsCanonicalize } from '@agenticprimitives/types';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { compactVerify, importJWK } from 'jose';

type ObjectValue = Record<string, unknown>;
type Profile = { definition: unknown; policy: unknown };
type ProfileDigests = (definition: unknown, policy: unknown) => { definitionDigest: string; policyDigest: string };
interface Release {
  estate: string;
  origin: string;
  kid: string;
  nbf: number;
  exp: number;
  profiles: readonly Profile[];
}
type Bindings = Readonly<Record<string, string | undefined>>;

const TYPE = 'ap.credential-types.v1';
const DIGEST = /^0x[0-9a-f]{64}$/;
const PART_SIZE = 4096;
const MAX_JWS = 64 * PART_SIZE;
const header = (kid: string) => ({ alg: 'ES256', typ: 'application/ap-credential-types+json', kid });
const string = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const strings = (x: unknown) => Array.isArray(x) && x.every(string);
const seconds = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

function fields(x: unknown, required: string[], optional: string[] = []): x is ObjectValue {
  return !!x && typeof x === 'object' && !Array.isArray(x) && required.every(k => Object.hasOwn(x, k)) &&
    Object.keys(x).every(k => required.includes(k) || optional.includes(k));
}

function check(value: unknown): asserts value {
  if (!value) throw Error('Invalid public credential release');
}

function checkTarget(estate: unknown, origin: unknown, kid: unknown) {
  check(string(estate) && /^[a-z0-9][a-z0-9-]{0,62}$/.test(estate) && string(kid) && !/\s/.test(kid));
  check(string(origin) && origin.startsWith('https://') && new URL(origin).origin === origin);
}

// A closed public projection prevents accidental publication of a proof, subject, private evidence or
// release metadata. Core owns the semantic checks when the operator prepares the release.
function publicPair(pair: unknown) {
  check(fields(pair, ['definition', 'policy']));
  const { definition: d, policy: p } = pair;
  check(fields(d, ['id', 'version', 'issuerKinds', 'jsonSchema', 'disclosure'], ['vct', 'openBadge']) &&
    string(d.id) && string(d.version) && strings(d.issuerKinds) && (d.vct === undefined || string(d.vct)) &&
    fields(d.jsonSchema, ['uri', 'digest']) && string(d.jsonSchema.uri) &&
    string(d.jsonSchema.digest) && DIGEST.test(d.jsonSchema.digest) &&
    fields(d.disclosure, ['alwaysDisclosed', 'selectivelyDisclosable']) &&
    strings(d.disclosure.alwaysDisclosed) && strings(d.disclosure.selectivelyDisclosable));
  const b = d.openBadge;
  check(b === undefined || (fields(b, ['achievementType', 'criteria'], ['image']) &&
    string(b.achievementType) && string(b.criteria) && (b.image === undefined || string(b.image))));
  const definitionDigest = credentialDigestOf(d);
  check(fields(p, ['type', 'version', 'definitionDigest', 'subjectKinds', 'issuerKinds', 'assurance',
    'requiredEvidence', 'maxEvidenceAgeSeconds', 'maxLifetimeSeconds', 'statusMethods', 'suites', 'requests']) &&
    p.type === 'CredentialTypePolicyV1' && p.definitionDigest === definitionDigest &&
    string(p.version) && strings(p.subjectKinds) && strings(p.issuerKinds) && string(p.assurance) &&
    strings(p.requiredEvidence) && seconds(p.maxEvidenceAgeSeconds) && seconds(p.maxLifetimeSeconds) &&
    strings(p.statusMethods) && strings(p.suites) && Array.isArray(p.requests) && p.requests.every(r =>
      fields(r, ['purpose', 'selectors', 'maxRetentionSeconds', 'onwardSharing']) &&
      string(r.purpose) && strings(r.selectors) && seconds(r.maxRetentionSeconds) && typeof r.onwardSharing === 'boolean'));
  const policyDigest = credentialDigestOf(p);
  return { definition: d, policy: p, definitionDigest, policyDigest, order: definitionDigest + policyDigest };
}

/** Operator-side only. Pass Core credentialProfileDigests and send the returned bytes to the external catalog signer. */
export function prepareHomeCredentialRelease(input: Release, credentialProfileDigests: ProfileDigests) {
  const { estate, origin, kid, nbf, exp, profiles } = input;
  checkTarget(estate, origin, kid);
  check(seconds(nbf) && seconds(exp) && nbf < exp && profiles.length > 0 && profiles.length <= 64);
  const rows = profiles.map(pair => {
    const row = publicPair(pair);
    const pins = credentialProfileDigests(row.definition, row.policy);
    check(pins.definitionDigest === row.definitionDigest && pins.policyDigest === row.policyDigest);
    return row;
  }).sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
  check(new Set(rows.map(row => row.order)).size === rows.length);
  const release = { type: TYPE, estate, origin, nbf, exp, profiles: rows.map(({ definition, policy }) => ({ definition, policy })) };
  const payload = new TextEncoder().encode(jcsCanonicalize(release));
  const protectedHeader = header(kid);
  // Two separators and the 86 base64url characters of the ES256 signature.
  const headerBytes = new TextEncoder().encode(JSON.stringify(protectedHeader)).length;
  check(Math.ceil(payload.byteLength * 4 / 3) + Math.ceil(headerBytes * 4 / 3) + 88 <= MAX_JWS);
  return { payload, protectedHeader, releaseDigest: credentialDigestOf(release),
    pins: rows.map(({ definitionDigest, policyDigest }) => ({ definitionDigest, policyDigest })) };
}

async function readRelease(pin: ObjectValue, jwt: string, digest: string, now: number) {
  const { kid, publicKeyJwk: key } = pin;
  checkTarget(pin.estate, pin.origin, kid);
  check(string(kid) && string(pin.releaseDigest) && DIGEST.test(pin.releaseDigest) && jwt.length <= MAX_JWS);
  check(fields(key, ['kty', 'crv', 'x', 'y'], ['alg', 'use', 'kid', 'key_ops', 'ext']) &&
    key.kty === 'EC' && key.crv === 'P-256' && string(key.x) && string(key.y) &&
    (key.alg === undefined || key.alg === 'ES256') && (key.use === undefined || key.use === 'sig') &&
    (key.kid === undefined || key.kid === kid) && (key.ext === undefined || typeof key.ext === 'boolean') &&
    (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.length === 1 && key.key_ops[0] === 'verify')));
  const { payload, protectedHeader } = await compactVerify(jwt, await importJWK(key, 'ES256'), { algorithms: ['ES256'] });
  check(jcsCanonicalize(protectedHeader) === jcsCanonicalize(header(kid)));
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload);
  const body: unknown = JSON.parse(text);
  check(fields(body, ['type', 'estate', 'origin', 'nbf', 'exp', 'profiles']) &&
    body.type === TYPE && body.estate === pin.estate && body.origin === pin.origin &&
    seconds(body.nbf) && seconds(body.exp) && body.nbf <= now && now < body.exp &&
    Array.isArray(body.profiles) && body.profiles.length > 0 && body.profiles.length <= 64 &&
    text === jcsCanonicalize(body) && credentialDigestOf(body) === pin.releaseDigest);
  let previous = '';
  let resource: ObjectValue | undefined;
  for (const pair of body.profiles) {
    const row = publicPair(pair);
    check(previous < row.order);
    previous = row.order;
    if (row.definitionDigest === digest) resource = row.definition;
    if (row.policyDigest === digest) resource = row.policy;
  }
  return resource;
}

function parsePin(pin: unknown) {
  check(fields(pin, ['estate', 'origin', 'kid', 'publicKeyJwk', 'releaseDigest']));
  return pin;
}

/** Verify the signed release before installing it. Supply the pin independently from the approved deployment. */
export async function homeCredentialTypeSettings(pin: unknown, jwt: string): Promise<Record<string, string>> {
  await readRelease(parsePin(pin), jwt, '', Math.floor(Date.now() / 1000));
  const config = jcsCanonicalize(pin);
  check(new TextEncoder().encode(config).length <= PART_SIZE);
  const settings: Record<string, string> = { ESTATE_CREDENTIAL_TYPES_PIN: config, ESTATE_CREDENTIAL_TYPES_JWS: jwt };
  // Worker secrets have an individual size limit. Split the ASCII envelope, never the signed payload.
  if (jwt.length > PART_SIZE) {
    const count = Math.ceil(jwt.length / PART_SIZE);
    settings.ESTATE_CREDENTIAL_TYPES_JWS = 'parts:' + count;
    for (let i = 0; i < count; i++) {
      settings['ESTATE_CREDENTIAL_TYPES_JWS_' + (i + 1)] = jwt.slice(i * PART_SIZE, (i + 1) * PART_SIZE);
    }
  }
  return settings;
}

function envelope(env: Bindings, value: string) {
  if (!value.startsWith('parts:')) return value;
  const count = Number(value.slice(6));
  check(Number.isInteger(count) && count >= 2 && count <= MAX_JWS / PART_SIZE && value === 'parts:' + count);
  let jwt = '';
  for (let i = 1; i <= count; i++) {
    const part = env['ESTATE_CREDENTIAL_TYPES_JWS_' + i];
    check(string(part) && (i === count ? part.length <= PART_SIZE : part.length === PART_SIZE));
    jwt += part;
  }
  return jwt;
}

export async function onHomeCredentialTypeGet(request: Request, env: Bindings): Promise<Response> {
  const headers = { 'content-type': 'application/json', 'access-control-allow-origin': '*',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  const refuse = (status: number) => new Response(null, { status, headers });
  if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405);
  const url = new URL(request.url);
  const digest = /^\/types\/(0x[0-9a-f]{64})\.json$/.exec(url.pathname)?.[1];
  const { ESTATE_CREDENTIAL_TYPES_PIN: config, ESTATE_CREDENTIAL_TYPES_JWS: jwt } = env;
  if (!digest || url.href !== url.origin + url.pathname || (!config && !jwt)) return refuse(404);
  if (!config || !jwt) return refuse(503);
  try {
    const pin = parsePin(JSON.parse(config));
    if (env.AP_HOME_STORAGE === 'd1' || env.AP_HOME_ESTATE || env.AP_HOME_DOMAIN) {
      check(pin.estate === env.AP_HOME_ESTATE && pin.origin === 'https://' + env.AP_HOME_DOMAIN);
    }
    if (url.origin !== pin.origin) return refuse(404);
    const resource = await readRelease(pin, envelope(env, jwt), digest, Math.floor(Date.now() / 1000));
    if (!resource) return refuse(404);
    return new Response(request.method === 'HEAD' ? null : jcsCanonicalize(resource), { headers });
  } catch {
    return refuse(503);
  }
}
