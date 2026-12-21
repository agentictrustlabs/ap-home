import { describe, expect, it } from 'vitest';
import { domainRuleOn } from './naming-ticket';

describe('the domain rule is a Home setting, on by default', () => {
  it('is on when unset or anything but "off"', () => {
    expect(domainRuleOn(undefined)).toBe(true);
    expect(domainRuleOn({})).toBe(true);
    expect(domainRuleOn({ NAMING_DOMAIN_RULE: 'on' })).toBe(true);
    expect(domainRuleOn({ NAMING_DOMAIN_RULE: '' })).toBe(true);
    expect(domainRuleOn({ NAMING_DOMAIN_RULE: 'false' })).toBe(true);
  });
  it('is off only when the Home says "off"', () => {
    expect(domainRuleOn({ NAMING_DOMAIN_RULE: 'off' })).toBe(false);
    expect(domainRuleOn({ NAMING_DOMAIN_RULE: ' OFF ' })).toBe(false);
  });
});
