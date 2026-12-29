import { describe, expect, it } from 'vitest';
import { credentialProfileDigests } from '@agenticprimitives/verifiable-credentials';
import { prepareHomeCredentialRelease } from './credential-types';
import { estateMembershipProfile } from '../../agent-runtime/src/estate-membership';
import { estateCredentialRowsAt } from '../../agent-runtime/src/estate-credential-types';

describe('the estate membership type in a Home’s signed type release', () => {
  it('is accepted by the release builder, under the digests the credential pins', () => {
    const { definition, policy, pins } = estateMembershipProfile('https://home.example');
    const release = prepareHomeCredentialRelease({
      estate: 'hope', origin: 'https://home.example', kid: 'catalog-1', nbf: 1_800_000_000, exp: 1_800_086_400,
      profiles: [{ definition, policy }],
    }, credentialProfileDigests);
    expect(release.pins).toEqual([pins]);
    expect(new TextDecoder().decode(release.payload)).toContain('urn:ap:EstateMembership');
  });
  it('accepts every row of the estate’s credential type table in one release, each under its own pins', () => {
    const profiles = estateCredentialRowsAt('https://home.example').map((row) => row.profile('https://home.example'));
    const release = prepareHomeCredentialRelease({
      estate: 'hope', origin: 'https://home.example', kid: 'catalog-1', nbf: 1_800_000_000, exp: 1_800_086_400,
      profiles: profiles.map(({ definition, policy }) => ({ definition, policy })),
    }, credentialProfileDigests);
    expect(release.pins).toEqual(profiles.map((p) => p.pins));
    const payload = new TextDecoder().decode(release.payload);
    for (const row of estateCredentialRowsAt('https://home.example')) expect(payload).toContain(row.typeId);
  });
});
