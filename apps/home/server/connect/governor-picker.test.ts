import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me'));
import { getClient } from '../../src/lib/oidc-clients';
import { appMayBear } from '../_lib/person-bearer';
import { governorPickerRows } from './related-orgs';

describe('AP Studio governor picker', () => {
  it('registers the local builder only for sign-in and the narrow organization view', () => {
    const client = getClient('ap-studio');
    expect(client?.redirect_uris).toEqual(['http://127.0.0.1:8794/']);
    expect(client?.allowed_delegation_templates).toEqual(['site-login']);
    expect(appMayBear('ap-studio', 'governing-organizations')).toBe(true);
    expect(appMayBear('ap-studio', 'related-orgs')).toBe(false);
    expect(appMayBear('ap-studio', 'channels')).toBe(false);
  });
  it('returns active organization identities and omits private grants and other links', () => {
    const identity = { orgAgent: '0x' + '2'.repeat(40), orgName: 'club.org', displayName: 'Club', kind: 'org', relationship: 'member' };
    expect(governorPickerRows([{ ...identity, operationalDelegation: {}, memberAccessDelegation: {}, purpose: 'private' },
      { ...identity, status: 'deleted' }, { ...identity, kind: 'workspace' }, { ...identity, kind: 'person' },
      { ...identity, relationship: 'self' }])).toEqual([identity]);
  });
});
