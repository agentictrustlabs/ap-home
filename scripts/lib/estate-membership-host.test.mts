import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estateMembershipHost } from './estate-membership-host.mts';

test('the membership host refuses settings that do not match the issuer vault’s pins', () => {
  const settings = { estate: 'hope', estateName: 'Hope', homeOrigin: 'https://home.example', chainId: 22,
    issuer: ('0x' + '1'.repeat(40)) as `0x${string}`, keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'k' };
  const authority = { profile: { issuer: '0x' + '9'.repeat(40), resolver: '0x' + '2'.repeat(40), chainId: 22, predicate: '0x' + '1'.repeat(64) },
    facets: [settings.keyId, 'issuer-key:sd-jwt:hope-connect-1'] } as never;
  assert.throws(() => estateMembershipHost(settings, authority, 'a'.repeat(64)), /membership_host_pins/);
});
