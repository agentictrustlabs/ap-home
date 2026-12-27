import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CompactSign, exportJWK, generateKeyPair } from 'jose';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { jcsCanonicalize } from '@agenticprimitives/types';
import { GET, HEAD } from '../app/types/[resource]/route';
import { homeCredentialTypeSettings, onHomeCredentialTypeGet, prepareHomeCredentialRelease } from './credential-types';

const origin = 'https://home.example.invalid';
const definition = {
  id: origin + '/achievements/course', version: '1', issuerKinds: ['org'],
  jsonSchema: { uri: origin + '/schema/course', digest: '0x' + 'a'.repeat(64) },
  disclosure: { alwaysDisclosed: ['achievement'], selectivelyDisclosable: [] },
  openBadge: { achievementType: 'Course', criteria: 'Pass the course' },
};
const policy = {
  type: 'CredentialTypePolicyV1', version: '1', definitionDigest: credentialDigestOf(definition),
  subjectKinds: ['person'], issuerKinds: ['org'], assurance: 'final-grade',
  requiredEvidence: ['signed-assessment'], maxEvidenceAgeSeconds: 300, maxLifetimeSeconds: 86400,
  statusMethods: ['BitstringStatusListEntry'], suites: ['es256-vc-jose'],
  requests: [{ purpose: 'estate-credit', selectors: ['achievement'], maxRetentionSeconds: 0, onwardSharing: false }],
};
const pair = { definition, policy };
const pins = { definitionDigest: credentialDigestOf(definition), policyDigest: credentialDigestOf(policy) };
const now = Math.floor(Date.now() / 1000);
const target = { estate: 'course-estate', origin, kid: 'publications-1' };
const input = { ...target, nbf: now - 10, exp: now + 300, profiles: [pair] };
const release = prepareHomeCredentialRelease(input, () => pins);
const body = JSON.parse(new TextDecoder().decode(release.payload));
const url = (digest: string = pins.definitionDigest) => origin + '/types/' + digest + '.json';

async function signedFixture() {
  const keys = await generateKeyPair('ES256');
  const publicKeyJwk = await exportJWK(keys.publicKey);
  const pin = { ...target, publicKeyJwk, releaseDigest: release.releaseDigest };
  const sign = (payload: Uint8Array = release.payload, header = release.protectedHeader) =>
    new CompactSign(payload).setProtectedHeader(header).sign(keys.privateKey);
  const env = { ESTATE_CREDENTIAL_TYPES_PIN: JSON.stringify(pin), ESTATE_CREDENTIAL_TYPES_JWS: await sign() };
  const read = (overrides = {}, jwt = env.ESTATE_CREDENTIAL_TYPES_JWS) => onHomeCredentialTypeGet(new Request(url()), {
    ESTATE_CREDENTIAL_TYPES_PIN: JSON.stringify({ ...pin, ...overrides }), ESTATE_CREDENTIAL_TYPES_JWS: jwt,
  });
  return { env, publicKeyJwk, sign, read };
}

describe('public credential resources', () => {
  let f: Awaited<ReturnType<typeof signedFixture>>;
  beforeAll(async () => { f = await signedFixture(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('serves only the named canonical definition or policy through the actual Home route, without contacting a holder or origin', async () => {
    for (const [key, value] of Object.entries(f.env)) vi.stubEnv(key, value);
    const offline = vi.fn(() => { throw Error('Unexpected network call'); });
    vi.stubGlobal('fetch', offline);
    for (const resource of [definition, policy]) {
      const address = url(credentialDigestOf(resource));
      const headers = { cookie: 'synthetic', authorization: 'Bearer synthetic' };
      const response = await GET(new Request(address, { headers }));
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(await response.text()).toBe(jcsCanonicalize(resource));
      const head = await HEAD(new Request(address, { method: 'HEAD' }));
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
    }
    expect(offline).not.toHaveBeenCalled();
  });

  it('does not list, resolve a supplied URL, use a forwarded host, serve another origin, or accept writes', async () => {
    for (const address of [url(release.releaseDigest), url(definition.jsonSchema.digest), url('latest'),
      url(pins.definitionDigest.toUpperCase()), url() + '?holder=other', url() + '#fragment',
      url().replace('home.', 'person.home.'), url().replace('https:', 'http:'), url().replace('0x', '%30x')]) {
      const r = await onHomeCredentialTypeGet(new Request(address, { headers: { 'x-forwarded-host': new URL(origin).host } }), f.env);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('');
    }
    expect((await onHomeCredentialTypeGet(new Request(url(), { method: 'POST' }), f.env)).status).toBe(405);
  });

  it('is opt-in, requires both bindings and checks each digest, key, estate and protected header independently', async () => {
    expect((await onHomeCredentialTypeGet(new Request(url()), {})).status).toBe(404);
    for (const key of Object.keys(f.env)) {
      expect((await onHomeCredentialTypeGet(new Request(url()), { ...f.env, [key]: undefined })).status).toBe(503);
    }
    const other = await signedFixture();
    const injected = { ...release.protectedHeader, jwk: other.publicKeyJwk };
    for (const response of await Promise.all([
      f.read({ estate: 'other' }), f.read({ releaseDigest: pins.policyDigest }), f.read({ kid: 'other' }),
      f.read({ publicKeyJwk: { ...f.publicKeyJwk, d: 'secret' } }), f.read({}, 'malformed'),
      f.read({}, other.env.ESTATE_CREDENTIAL_TYPES_JWS), f.read({}, await f.sign(release.payload, injected)),
    ])) {
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('');
    }
  });

  it('preflights a large signed catalog and checks its Worker parts and estate reservation', async () => {
    const pin = JSON.parse(f.env.ESTATE_CREDENTIAL_TYPES_PIN);
    expect(await homeCredentialTypeSettings(pin, f.env.ESTATE_CREDENTIAL_TYPES_JWS)).toEqual({
      ...f.env, ESTATE_CREDENTIAL_TYPES_PIN: jcsCanonicalize(pin),
    });
    const profiles = Array.from({ length: 6 }, (_, i) => ({ definition, policy: { ...policy, version: String(i + 1) } }));
    const large = prepareHomeCredentialRelease({ ...input, profiles }, (_, p) =>
      ({ ...pins, policyDigest: credentialDigestOf(p as object) }));
    const jwt = await f.sign(large.payload);
    await expect(homeCredentialTypeSettings(pin, jwt)).rejects.toThrow();
    const settings = await homeCredentialTypeSettings({ ...pin, releaseDigest: large.releaseDigest }, jwt);
    expect(settings.ESTATE_CREDENTIAL_TYPES_JWS).toMatch(/^parts:/);
    expect(Object.values(settings).every(v => v.length <= 4096)).toBe(true);
    const read = (change = {}) => onHomeCredentialTypeGet(new Request(url()), {
      AP_HOME_STORAGE: 'd1', AP_HOME_ESTATE: target.estate, AP_HOME_DOMAIN: new URL(origin).host, ...settings, ...change,
    });
    expect((await read()).status).toBe(200);
    for (const changes of [{ AP_HOME_ESTATE: 'other' }, { AP_HOME_DOMAIN: undefined }, { AP_HOME_DOMAIN: 'other.invalid' },
      { ESTATE_CREDENTIAL_TYPES_JWS_2: undefined }, { ESTATE_CREDENTIAL_TYPES_JWS_1: settings.ESTATE_CREDENTIAL_TYPES_JWS_2 },
      { ESTATE_CREDENTIAL_TYPES_JWS: 'parts:9000' }]) {
      expect((await read(changes)).status).toBe(503);
    }
  });

  it('checks the release interval on each request', async () => {
    vi.useFakeTimers();
    for (const [t, expected] of [[input.nbf - 1, 503], [input.nbf, 200], [input.exp - 1, 200], [input.exp, 503]]) {
      vi.setSystemTime(t * 1000);
      expect((await f.read()).status).toBe(expected);
    }
  });

  it('rejects even signed and re-pinned private data, cross-profile policies, duplicates and noncanonical bytes', async () => {
    const changed = { ...policy, definitionDigest: pins.policyDigest };
    for (const candidate of [
      { ...body, proof: 'a field excluded by the credential hash' },
      { ...body, profiles: [pair, pair] },
      { ...body, profiles: [{ definition, policy: changed }] },
      { ...body, profiles: [{ definition, policy: { ...policy, credentialSubject: { name: 'private' } } }] },
      { ...body, profiles: [{ definition, policy: { ...policy, requests: [{ ...policy.requests[0], proof: 'private' }] } }] },
      { ...body, profiles: [{ definition, policy: { ...policy, requiredEvidence: [{ holder: 'private' }] } }] },
    ]) {
      const signed = await f.sign(new TextEncoder().encode(jcsCanonicalize(candidate)));
      expect((await f.read({ releaseDigest: credentialDigestOf(candidate) }, signed)).status).toBe(503);
    }
    const altered = await f.sign(new TextEncoder().encode(jcsCanonicalize(body) + ' '));
    expect((await f.read({}, altered)).status).toBe(503);
  });

  it('requires Core validation, rejects an inconsistent commitment, and produces deterministic version order', () => {
    expect(() => prepareHomeCredentialRelease(input, () => { throw Error('Core refused'); })).toThrow('Core refused');
    expect(() => prepareHomeCredentialRelease(input, () => ({ ...pins, policyDigest: pins.definitionDigest }))).toThrow();
    expect(() => prepareHomeCredentialRelease({ ...input, profiles: [pair, pair] }, () => pins)).toThrow();
    const second = { definition, policy: { ...policy, version: '2' } };
    const check = () => ({ ...pins, policyDigest: credentialDigestOf(second.policy) });
    const prepare = (profiles: typeof pair[]) => prepareHomeCredentialRelease({ ...input, profiles },
      (_, p) => p === second.policy ? check() : pins);
    expect(prepare([pair, second])).toEqual(prepare([second, pair]));
    expect(prepare([pair, second]).pins).toHaveLength(2);
  });
});
