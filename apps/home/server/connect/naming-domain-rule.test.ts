import { describe, expect, it } from 'vitest';
import { domainRule, exactDomainCheck } from './naming-ticket';

const OWNER = '0x' + 'ab'.repeat(20);
/** A DNS-over-HTTPS stand-in: `hosts` exist (A record); `txt` maps `_ens.<name>` to its TXT strings. */
const doh = (hosts: string[], txt: Record<string, string[]> = {}, fail = false): typeof fetch =>
  (async (url: string) => {
    if (fail) return new Response('', { status: 502 });
    const u = new URL(url); const name = u.searchParams.get('name')!; const type = u.searchParams.get('type');
    if (type === 'TXT') return Response.json({ Status: 0, Answer: (txt[name] ?? []).map((d) => ({ type: 16, data: '"' + d + '"' })) });
    return Response.json(hosts.includes(name) && type === 'A' ? { Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] } : { Status: 3 });
  }) as unknown as typeof fetch;

describe('the domain rule is a Home setting', () => {
  it('is exact by default; label and off only when the Home says so', () => {
    expect(domainRule(undefined)).toBe('exact');
    expect(domainRule({ NAMING_DOMAIN_RULE: '' })).toBe('exact');
    expect(domainRule({ NAMING_DOMAIN_RULE: 'whatever' })).toBe('exact');
    expect(domainRule({ NAMING_DOMAIN_RULE: ' LABEL ' })).toBe('label');
    expect(domainRule({ NAMING_DOMAIN_RULE: 'off' })).toBe('off');
  });
  it('exact: a name that is not in DNS needs nothing', async () => {
    expect(await exactDomainCheck('nobody-has-this.me', OWNER, doh([]))).toEqual({ registered: false, proven: false, unknown: false });
  });
  it('exact: a registered domain is refused unless its _ens TXT names the owner', async () => {
    expect(await exactDomainCheck('rpedersen.me', OWNER, doh(['rpedersen.me']))).toMatchObject({ registered: true, proven: false });
    expect(await exactDomainCheck('rpedersen.me', OWNER, doh(['rpedersen.me'], { '_ens.rpedersen.me': ['a=0x' + 'cd'.repeat(20)] }))).toMatchObject({ registered: true, proven: false });
    expect(await exactDomainCheck('rpedersen.me', OWNER, doh(['rpedersen.me'], { '_ens.rpedersen.me': ['a=' + OWNER.toUpperCase().replace('0X', '0x')] }))).toMatchObject({ registered: true, proven: true });
    expect(await exactDomainCheck('rpedersen.me', null, doh(['rpedersen.me'], { '_ens.rpedersen.me': ['a=' + OWNER] }))).toMatchObject({ registered: true, proven: false });
  });
  it('exact: DNS that cannot be asked is never "free"', async () => {
    expect((await exactDomainCheck('maya.me', OWNER, doh([], {}, true))).unknown).toBe(true);
  });
});
