import { describe, expect, it } from 'vitest';
import type { EstateServicesPublic } from './estate-services';
import { personNameRoute } from './person-name-route';

describe('first public name and rename use the same desk', () => {
  const town = 3432073, commons = 3431798;
  const cfg = { coin: { chainId: town, commonsChainId: commons, commonsSubregistries: { me: '0x1234' } } } as unknown as EstateServicesPublic;
  it('does not offer a local claim before the estate has answered', () => {
    expect(personNameRoute(town, commons, undefined, 'me')).toBe('checking');
    expect(personNameRoute(town, commons, null, 'me')).toBe('unavailable');
    expect(personNameRoute(town, commons, cfg, 'other')).toBe('unavailable');
  });
  it('uses the AP Commons desk even for a locally unpriced ending', () => {
    expect(personNameRoute(town, commons, cfg, 'me')).toBe('commons');
    expect(personNameRoute(town, undefined, cfg, 'me')).toBe('commons');
  });
  it('refuses a cross-wired desk and preserves standalone and same-chain claims', () => {
    expect(personNameRoute(town, commons + 1, cfg, 'me')).toBe('unavailable');
    expect(personNameRoute(town + 1, commons, cfg, 'me')).toBe('unavailable');
    expect(personNameRoute(town, undefined, null, 'me')).toBe('local');
    expect(personNameRoute(town, town, null, 'me')).toBe('local');
  });
});
