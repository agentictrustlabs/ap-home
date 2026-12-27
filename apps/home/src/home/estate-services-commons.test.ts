// Spec 460 §0b′ — when Commons is another chain (Front Range Town 3432062 → AP Commons 3431798): availability is read
// from the federated naming service (`GET <naming>/api/name/<name>`), and after a bridged payment the card asks it
// until the name is the person's. Also: the badge email is picked from the person's verified Security emails.
import { describe, expect, it } from 'vitest';
import { commonsNameState, isBridged, parseEstateServicesConfig, toPublic } from '../lib/estate-services';
import { verifiedEmailsOf } from './credentials';
import { commonsNamingOrigin, readCommonsName, waitForCommonsName } from './estate-services-client';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const PERSON = A(0x1111);
const cfgOf = (namingUrl?: string) => toPublic(parseEstateServicesConfig(JSON.stringify({
  federation: { coin: { chainId: 3432062, commonsChainId: 3431798, coin: A(1), credits: A(2), services: A(3), desk: A(4), bridge: A(5), commonsSubregistries: { me: A(6) }, ...(namingUrl ? { namingUrl } : {}) } },
}))!, null);

describe('which chain a name lives on', () => {
  it('is bridged when Commons is another chain', () => {
    expect(isBridged({ chainId: 3432062, commonsChainId: 3431798 })).toBe(true);
    expect(isBridged({ chainId: 3431798, commonsChainId: 3431798 })).toBe(false);
  });
  it('asks the configured naming service, else this Home’s town’s; an http origin elsewhere is refused', () => {
    expect(commonsNamingOrigin(cfgOf('https://names.commons.example/x'))).toBe('https://names.commons.example');
    expect(commonsNamingOrigin(cfgOf())).toMatch(/^https:\/\//);
    expect(() => cfgOf('http://names.example')).toThrow(/namingUrl/);
  });
});

describe('the naming service’s answer, for the person', () => {
  it('free, theirs, someone else’s, not claimable, unknown', () => {
    expect(commonsNameState({ status: 'available', owner: null, agent: null }, PERSON)).toBe('available');
    expect(commonsNameState({ status: 'expired', owner: A(9), agent: null }, PERSON)).toBe('available');
    expect(commonsNameState({ status: 'registered', owner: A(9), agent: PERSON.toUpperCase().replace('0X', '0x') }, PERSON)).toBe('target');
    expect(commonsNameState({ status: 'registered', owner: PERSON, agent: A(9) }, PERSON)).toBe('mine');
    expect(commonsNameState({ status: 'registered', owner: null, agent: PERSON }, PERSON)).toBe('unknown');
    expect(commonsNameState({ status: 'registered', owner: A(0), agent: PERSON }, PERSON)).toBe('unknown');
    expect(commonsNameState({ status: 'registered', owner: A(9), agent: A(9) }, PERSON)).toBe('taken');
    expect(commonsNameState({ status: 'not-claimable', owner: null, agent: null }, PERSON)).toBe('unclaimable');
    expect(commonsNameState(null, PERSON)).toBe('unknown');
  });
  it('reads GET <naming>/api/name/<name>; a failed read is null, not "free"', async () => {
    const cfg = cfgOf('https://names.commons.example');
    const seen: string[] = [];
    const ok = (async (u: string) => { seen.push(u); return new Response(JSON.stringify({ status: 'available', owner: null, agent: null })); }) as unknown as typeof fetch;
    expect(await readCommonsName(cfg, 'grace.me', ok)).toEqual({ status: 'available', owner: null, agent: null });
    expect(seen[0]).toBe('https://names.commons.example/api/name/grace.me');
    const down = (async () => new Response('no', { status: 502 })) as unknown as typeof fetch;
    expect(await readCommonsName(cfg, 'grace.me', down)).toBeNull();
  });
  it('never reports a bridged purchase complete on a target-only match', async () => {
    const cfg = cfgOf('https://names.commons.example');
    const pointsHere = async () => Response.json({ status: 'registered', owner: A(9), agent: PERSON });
    expect(await waitForCommonsName(cfg, 'grace.me', PERSON as Parameters<typeof waitForCommonsName>[2], {
      fetchFn: pointsHere, sleep: async () => undefined, tries: 2,
    })).toBe(false);
  });
  it('after a bridged payment, asks until the name is the person’s — and gives up honestly', async () => {
    const cfg = cfgOf('https://names.commons.example');
    let n = 0;
    const relayed = (async () => new Response(JSON.stringify(++n < 3 ? { status: 'available', owner: null, agent: null } : { status: 'registered', owner: PERSON, agent: PERSON }))) as unknown as typeof fetch;
    expect(await waitForCommonsName(cfg, 'grace.me', PERSON as `0x${string}`, { fetchFn: relayed, sleep: async () => undefined })).toBe(true);
    expect(n).toBe(3);
    const never = (async () => new Response(JSON.stringify({ status: 'available', owner: null, agent: null }))) as unknown as typeof fetch;
    expect(await waitForCommonsName(cfg, 'grace.me', PERSON as `0x${string}`, { fetchFn: never, sleep: async () => undefined, tries: 4 })).toBe(false);
  });
});

describe('the badge email', () => {
  it('is picked from the person’s verified Security emails, newest first, unlinked ones left out', () => {
    expect(verifiedEmailsOf([
      { kind: 'email', value: 'Old@Example.org', linkedAt: '2026-01-01T00:00:00Z' },
      { kind: 'phone', value: '+15555550100', linkedAt: '2026-06-01T00:00:00Z' },
      { kind: 'email', value: 'gone@example.org', linkedAt: '2026-05-01T00:00:00Z', unlinkedAt: '2026-05-02T00:00:00Z' },
      { kind: 'email', value: 'new@example.org', linkedAt: '2026-07-01T00:00:00Z' },
    ])).toEqual(['new@example.org', 'old@example.org']);
  });
});
