// A person's public page at the front door of their own host: which requests reach it, and what it will and will not show.
import { describe, expect, it } from 'vitest';
import { agentWebRewrites, personPageRewrites, PERSON_PAGE_HOME_QUERIES } from '../src/lib/agent-web-rewrites.mjs';
import { PERSON_PAGE_CSP, httpsUrl, onPersonPage, personPageLabel, renderPersonPage } from './person-page';

const DOMAIN = 'example.me', HOLDER = '0x' + 'a1'.repeat(20), OTHER = '0x' + 'b2'.repeat(20);
const env = { DOMAIN, CLIENT: 'ws-estate-teams', A2A_BASE: 'https://teams-a2a-estate.operator.workers.dev' };
const projection = { person: HOLDER, label: 'sam-rider', shown_name: 'Sam Rider', headline: 'Riding for a cure', why_i_ride: 'For my friend.\n\nAnd for yours.',
  story: 'It began in spring.', goal: '$2,500', photo: 'https://images.example/sam.jpg', give_link: 'https://give.example/sam',
  teams: [{ name: 'The Spokes', site: 'https://spokes.example/' }], site: { name: 'Teams', url: 'https://teams.example/' }, updated_at: '2027-01-01T00:00:00Z' };

describe('the rewrite', () => {
  it('exists only in a build that names the app, and leaves the identity rules as they were', () => {
    expect(personPageRewrites(DOMAIN, undefined)).toEqual([]);
    expect(personPageRewrites(DOMAIN, '')).toEqual([]);
    expect(personPageRewrites(undefined, 'ws-estate-teams')).toEqual([]);
    const before = JSON.stringify(agentWebRewrites(DOMAIN));
    personPageRewrites(DOMAIN, 'ws-estate-teams');
    expect(JSON.stringify(agentWebRewrites(DOMAIN))).toBe(before);
    expect(agentWebRewrites(DOMAIN).map((r) => r.source)).toEqual(['/.well-known/did.json', '/.well-known/agent-card.json', '/api/a2a']);
  });
  it('takes only "/" on a one-label host of the domain, never `www`, the apex, or a Home ceremony', () => {
    const rules = personPageRewrites(DOMAIN, 'ws-estate-teams');
    expect(rules.map((r) => [r.source, r.destination])).toEqual([['/', '/person-page']]);
    const host = new RegExp(`^${rules[0]!.has[0]!.value}$`); // how Next reads a host condition
    expect([`sam-rider.${DOMAIN}`, `sam.${DOMAIN}`].every((h) => host.test(h))).toBe(true);
    expect([DOMAIN, `www.${DOMAIN}`, `a.b.${DOMAIN}`, `sam.${DOMAIN}.evil.test`, 'sam.other.me'].some((h) => host.test(h))).toBe(false);
    expect(rules[0]!.has[0]!.value).toContain(DOMAIN); // the host as it is, so a Home filled in from a template carries its own
    expect(personPageRewrites('example.me|.*', 'ws-estate-teams')).toEqual([]);
    expect(rules[0]!.missing.map((m) => m.key)).toEqual(PERSON_PAGE_HOME_QUERIES);
    expect(PERSON_PAGE_HOME_QUERIES).toEqual(expect.arrayContaining(['start', 'signin', 'client_id', 'delegate']));
  });
});

describe('the page', () => {
  it('shows what the holder of the name published', () => {
    const { status, html } = renderPersonPage(projection, HOLDER.toUpperCase().replace('0X', '0x'), 'sam-rider');
    expect(status).toBe(200);
    expect(html).toContain('<h1>Sam Rider</h1>');
    expect(html).toContain('<h2>Why I ride</h2><p>For my friend.</p><p>And for yours.</p>');
    expect(html).toContain('<img src="https://images.example/sam.jpg" alt="Photo of Sam Rider"');
    expect(html).toContain('href="https://give.example/sam"');
    expect(html).toContain('Give on the official page');
    expect(html).toContain('<a href="https://spokes.example/" rel="noopener noreferrer">The Spokes</a>');
    expect(html).toContain('Maintained on <a href="https://teams.example/" rel="noopener noreferrer">Teams</a>');
    expect(html).not.toMatch(/<script/i);
  });
  it('is not found when the projection is another account’s, or names nobody', () => {
    for (const p of [{ ...projection, person: OTHER }, { ...projection, person: undefined }, { ...projection, person: 7 }, null, [], 'text', { ...projection, person: HOLDER + '0' }]) {
      const out = renderPersonPage(p, HOLDER, 'sam-rider');
      expect(out.status).toBe(404);
      expect(out.html).toContain('No page here yet');
      expect(out.html).not.toContain('Sam Rider');
    }
    expect(renderPersonPage(projection, '', 'sam-rider').status).toBe(404);
  });
  it('escapes every field, so nothing published can become markup', () => {
    const bad = '<script>alert(1)</script>"\'><img src=x onerror=alert(1)>';
    const { status, html } = renderPersonPage({ person: HOLDER, shown_name: bad, headline: bad, why_i_ride: bad, story: bad, goal: bad,
      teams: [{ name: bad, site: 'https://spokes.example/"><script>alert(1)</script>' }], site: { name: bad, url: 'https://teams.example/' }, updated_at: bad }, HOLDER, 'sam-rider');
    expect(status).toBe(200);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img src=x/i);
    expect(html).not.toMatch(/onerror=alert\(1\)>/);
    expect(html).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(html.match(/<a /g)?.length).toBe(2); // the team and the site, each an escaped https address
  });
  it('links and shows only https addresses', () => {
    for (const u of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>', 'http://give.example/', '//give.example/', 'https://user:pw@give.example/', 'vbscript:x', '', 7, null, 'https://' + 'a'.repeat(2100)]) expect(httpsUrl(u)).toBeNull();
    expect(httpsUrl('https://give.example/sam?x=1')).toBe('https://give.example/sam?x=1');
    const { html } = renderPersonPage({ ...projection, photo: 'javascript:alert(1)', give_link: 'javascript:alert(1)', teams: [{ name: 'The Spokes', site: 'javascript:alert(1)' }], site: { name: 'Teams', url: 'data:text/html,x' } }, HOLDER, 'sam-rider');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('class="give"');
    expect(html).not.toContain('<a ');
    expect(html).toContain('<li>The Spokes</li>');
    expect(html).toContain('Maintained on Teams');
  });
  it('shows no Give link unless one was published, and cuts what is too long', () => {
    const { html } = renderPersonPage({ person: HOLDER, story: 'x'.repeat(20000), teams: Array(40).fill({ name: 'T' }) }, HOLDER, 'sam-rider');
    expect(html).not.toContain('Give');
    expect(html).toContain('<h1>sam-rider</h1>');
    expect(html.length).toBeLessThan(12000);
    expect(html.match(/<li>/g)?.length).toBe(12);
  });
});

describe('the handler', () => {
  const at = (host: string, init?: RequestInit) => new Request(`https://${host}/`, init);
  const holds: (l: string) => Promise<string | null> = async (l) => (l === 'sam-rider' ? HOLDER : null);
  const never = async () => { throw Error('must not be asked'); };
  it('reads the label from a person’s host only', () => {
    expect(personPageLabel(at(`sam-rider.${DOMAIN}`), DOMAIN)).toBe('sam-rider');
    for (const h of [DOMAIN, `www.${DOMAIN}`, `a.b.${DOMAIN}`, `-sam.${DOMAIN}`, 'sam.other.me', 'sam.exampleXme', `sam.${DOMAIN}.evil.test`]) expect(personPageLabel(at(h), DOMAIN)).toBeNull();
    expect(personPageLabel(at(`sam.${DOMAIN}`), undefined)).toBeNull();
  });
  it('is not found, and asks nobody, without the build input, a registered app, or a person’s host', async () => {
    for (const e of [{ ...env, CLIENT: undefined }, { ...env, A2A_BASE: undefined }, { ...env, A2A_BASE: 'http://insecure.example' }]) expect((await onPersonPage(at(`sam-rider.${DOMAIN}`), e, never, never)).status).toBe(404);
    expect((await onPersonPage(at(`www.${DOMAIN}`), env, never, never)).status).toBe(404);
    expect((await onPersonPage(at(DOMAIN), env, never, never)).status).toBe(404);
  });
  it('asks the chain, then that app’s public projection, with no credentials, and answers under a strict policy', async () => {
    const asked: Array<[string, RequestInit | undefined]> = [];
    const r = await onPersonPage(at(`sam-rider.${DOMAIN}`, { headers: { cookie: 'session=secret', authorization: 'Bearer secret' } }), env, holds,
      async (u, init) => { asked.push([u, init]); return Response.json(projection); });
    expect(r.status).toBe(200);
    expect(asked.map(([u]) => u)).toEqual(['https://teams-a2a-estate.operator.workers.dev/public/me-sam-rider']);
    expect(asked[0]![1]).toMatchObject({ credentials: 'omit', redirect: 'error', headers: { accept: 'application/json' } });
    expect(JSON.stringify(asked[0]![1]!.headers)).not.toContain('secret');
    expect(r.headers.get('content-security-policy')).toBe(PERSON_PAGE_CSP);
    expect(PERSON_PAGE_CSP).toBe("default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('public, max-age=60');
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await r.text()).toContain('<h1>Sam Rider</h1>');
  });
  it('is the same friendly not-found for a name nobody holds, another account’s page, and an app that fails', async () => {
    const json = async () => Response.json(projection);
    const cases: Array<Promise<Response>> = [
      onPersonPage(at(`nobody.${DOMAIN}`), env, holds, never),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, async () => OTHER, json),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, async () => { throw Error('rpc down'); }, never),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, holds, async () => new Response('nope', { status: 500 })),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, holds, async () => new Response(null, { status: 404 })),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, holds, async () => { throw Error('timeout'); }),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, holds, async () => new Response('<html>')),
      onPersonPage(at(`sam-rider.${DOMAIN}`), env, holds, async () => new Response(JSON.stringify({ ...projection, story: 'x'.repeat(70000) }))),
    ];
    for (const r of await Promise.all(cases)) {
      expect(r.status).toBe(404);
      expect(r.headers.get('content-security-policy')).toBe(PERSON_PAGE_CSP);
      const html = await r.text();
      expect(html).toContain('No page here yet');
      expect(html).not.toContain('Sam Rider');
    }
  });
  it('only reads', async () => {
    expect((await onPersonPage(at(`sam-rider.${DOMAIN}`, { method: 'POST', body: '{}' }), env, never, never)).status).toBe(405);
  });
});
