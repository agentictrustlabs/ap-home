import { describe, expect, it } from 'vitest';
import { credentialDigestOf, credentialProfileDigests } from '@agenticprimitives/verifiable-credentials';
import { reservedTerms } from '@ap-home/shared/person-access';
import { estateCredentialRowsAt } from '../../agent-runtime/src/estate-credential-types';
import { estateCredentialDocuments, estateCredentialProfiles, onEstateCredentialDocumentGet } from './estate-credential-documents';
import { prepareHomeCredentialRelease } from './credential-types';

const origin = 'https://home.hope.example';
const env = { AP_HOME_DOMAIN: 'home.hope.example' };
const get = (path: string, init?: RequestInit, bindings = env) => onEstateCredentialDocumentGet(new Request(origin + path, init), bindings);

describe('the estate’s credential type documents at the Home’s origin', () => {
  it('serves every URL a row names, and each document hashes to the digest the row pins', async () => {
    expect(estateCredentialRowsAt(origin).length).toBeGreaterThanOrEqual(2);
    for (const row of estateCredentialRowsAt(origin)) {
      const { schema, definition, pins } = row.profile(origin);
      // The one URL the definition itself carries.
      expect(definition.jsonSchema.uri).toBe(origin + '/credentials/' + row.resource + '/subject.json');
      const subject = await get(new URL(definition.jsonSchema.uri).pathname);
      expect(subject.status).toBe(200);
      expect(credentialDigestOf(await subject.json())).toBe(definition.jsonSchema.digest);
      expect(credentialDigestOf(schema)).toBe(definition.jsonSchema.digest);
      const served = { definition: await (await get('/credentials/' + row.resource + '/definition.json')).json(),
        policy: await (await get('/credentials/' + row.resource + '/policy.json')).json() };
      expect(credentialDigestOf(served.definition)).toBe(pins.definitionDigest);
      expect(credentialDigestOf(served.policy)).toBe(pins.policyDigest);
      expect(credentialProfileDigests(served.definition, served.policy)).toEqual(pins);
    }
  });
  it('serves the reserved policy only at AP1 without exposing members or changing the signed v1 catalog', async () => {
    const base = '/credentials/EstateMembership/';
    const ap1 = (path: string) => onEstateCredentialDocumentGet(new Request(reservedTerms.iss + base + path),
      { AP_HOME_DOMAIN: new URL(reservedTerms.iss).host });
    const reply = ap1('2/policy.json');
    expect(reply.status).toBe(200);
    expect(reply.headers.get('set-cookie')).toBeNull();
    const definition = await ap1('1/definition.json').json(), policy = await reply.json();
    expect(credentialProfileDigests(definition,policy)).toEqual({
      definitionDigest: reservedTerms.definitionDigest, policyDigest: reservedTerms.policyDigest,
    });
    expect(policy.assurance).toBe('estate-reserved-control');
    expect(estateCredentialProfiles(reservedTerms.iss).some(p => credentialDigestOf(p.policy) === reservedTerms.policyDigest)).toBe(false);
    for (const path of ['2/policy.json?member=1','2/members','2/subject.json']) expect(ap1(path).status).toBe(404);
    expect(get(base + '2/policy.json').status).toBe(404);
  });
  it('is deterministic: the same bytes on every request, in canonical form', async () => {
    for (const path of estateCredentialDocuments(origin).keys()) {
      const [a, b] = [await (await get(path)).text(), await (await get(path)).text()];
      expect(a).toBe(b);
      expect(a).toBe(estateCredentialDocuments(origin).get(path)!.body);
      expect(a).not.toMatch(/\s"|:\s/);
    }
  });
  it('serves the inline terms the email row’s credential names', async () => {
    const context = estateCredentialRowsAt(origin).find((row) => row.profile(origin).context)!.profile(origin).context!;
    const terms = await get('/credentials/terms/v1');
    expect(terms.headers.get('content-type')).toBe('application/ld+json');
    expect((await terms.json())['@context']).toMatchObject(context);
    for (const iri of Object.values(context)) expect(iri.startsWith(origin + '/credentials/terms/v1#')).toBe(true);
  });
  it('gives the release tool the same pairs, so /types/<digest>.json can never disagree with these documents', () => {
    const profiles = estateCredentialProfiles(origin);
    const release = prepareHomeCredentialRelease({ estate: 'hope', origin, kid: 'catalog-1', nbf: 1, exp: 2, profiles }, credentialProfileDigests);
    expect(release.pins.map((p) => p.policyDigest).sort()).toEqual(estateCredentialRowsAt(origin).map((row) => row.profile(origin).pins.policyDigest).sort());
  });
  it('serves the same bytes on a Home that states its address as an origin (one built outside Cloudflare)', async () => {
    const path = '/credentials/EstateMembership/1/subject.json';
    expect(await (await get(path, undefined, { NEXT_PUBLIC_HOME_ORIGIN: origin } as never)).text()).toBe(await (await get(path)).text());
  });
  it('is public and read-only, and answers for this Home’s origin only', async () => {
    const ok = await get('/credentials/EstateMembership/1/subject.json');
    expect(ok.headers.get('access-control-allow-origin')).toBe('*');
    expect(ok.headers.get('set-cookie')).toBeNull();
    expect((await get('/credentials/EstateMembership/1/subject.json', { method: 'HEAD' })).status).toBe(200);
    expect((await get('/credentials/EstateMembership/1/subject.json', { method: 'POST' })).status).toBe(405);
    for (const path of ['/credentials/EstateMembership/2/subject.json', '/credentials/Unknown/1/subject.json', '/credentials/EstateMembership/1/subject.json?x=1', '/credentials/'])
      expect((await get(path)).status).toBe(404);
    expect((await get('/credentials/EstateMembership/1/subject.json', undefined, { AP_HOME_DOMAIN: 'other.example' })).status).toBe(404);
    expect((await get('/credentials/EstateMembership/1/subject.json', undefined, {} as never)).status).toBe(404);
  });
});
