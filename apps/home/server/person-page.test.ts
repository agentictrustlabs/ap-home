// A person's public page at the front door of their own host: which requests reach it, and what it will and will not show.
import { describe, expect, it } from 'vitest';
import { agentWebRewrites, personPageRewrites, PERSON_PAGE_HOME_QUERIES } from '../src/lib/agent-web-rewrites.mjs';
import { contrastRatio, hexColor, httpsUrl, labelForDisplay, onPersonPage, personPageCsp, personPageLabel, readableOn, renderPersonPage } from './person-page';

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
  const theme = { color: '#1F5FA8', banner: 'https://images.example/team.jpg', team: { name: 'Hill Climbers', site: 'https://hill.example/' } };
  it('shows what the holder of the name published, as their own page', () => {
    const { status, html } = renderPersonPage(projection, HOLDER.toUpperCase().replace('0X', '0x'), 'sam-rider');
    expect(status).toBe(200);
    expect(html).toContain('<h1>Sam Rider</h1>');
    expect(html).toContain('<h2 class="eyebrow">Why I ride</h2><blockquote class="pull"><p>For my friend.</p><p>And for yours.</p></blockquote>');
    expect(html).toContain('<h2 class="eyebrow">My goal</h2><p class="stat">$2,500</p>');
    expect(html).toContain('<div class="pic"><img src="https://images.example/sam.jpg" alt="Photo of Sam Rider"');
    // The bar is the person's: their initials and name, and their own Give button. Nothing of the team's.
    expect(html).toContain('<header class="bar"><div class="wrap"><span class="brand"><span class="mark" aria-hidden="true">SR</span><b>Sam Rider</b></span><div class="nav"><a class="btn" href="https://give.example/sam" rel="noopener noreferrer">Give to my ride</a></div></div></header>');
    expect(html).toContain('<div class="acts"><a class="btn white" href="https://give.example/sam" rel="noopener noreferrer">Give to my ride</a></div>');
    expect(html.match(/Give to my ride/g)?.length).toBe(3); // bar, hero, and after the story
    // The team is named where the person refers to it, and linked only there.
    expect(html).toContain('<p class="eyebrow">Riding with <a href="https://spokes.example/" rel="noopener noreferrer">The Spokes</a></p>');
    expect(html).toContain('<h2 class="eyebrow">My team</h2><ul class="chips"><li><a href="https://spokes.example/" rel="noopener noreferrer">The Spokes</a></li></ul>');
    expect(html.match(/href="https:\/\/spokes\.example\/[^"]*"/g)).toEqual(['href="https://spokes.example/"', 'href="https://spokes.example/"']);
    expect(html).not.toMatch(/Join our team|Visit the team|Ride with|Donate|#ride|#donate|#events|class="panel"/);
    expect(html).toContain('<div class="footname">Sam Rider</div>');
    expect(html).toContain('Made on <a href="https://teams.example/" rel="noopener noreferrer">Teams</a> · Updated 2027-01-01');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/ style=/); // the one style block is all the style there is
    expect(html.match(/<h1/g)?.length).toBe(1);
    for (const part of ['<html lang="en">', '<main>', '<footer class="foot">', '<meta name="description" content="Riding for a cure">',
      '<meta property="og:title" content="Sam Rider — Riding for a cure">', '<meta property="og:image" content="https://images.example/sam.jpg">']) expect(html).toContain(part);
    expect(html).not.toMatch(/Photos|From our rides/); // a projection from before photos and themes renders as it is
  });
  it('wears the team’s colour and uses its pictures, and never sends the reader to the team to join or give', () => {
    const photos = Array.from({ length: 15 }, (_, i) => `https://images.example/ride-${i}.jpg`);
    const full = { ...theme, blurb: 'We ride every Saturday.', cause: 'Riding for the children’s ward',
      images: Array.from({ length: 6 }, (_, i) => `https://images.example/team-${i}.jpg`), join: 'https://join.example/hill', give: 'https://give.example/hill' };
    const { html, style } = renderPersonPage({ ...projection, photos, theme: full }, HOLDER, 'sam-rider');
    expect(style).toContain(':root{--team:#1f5fa8;--on:#ffffff;--link:#1f5fa8;');
    expect(html).toContain(`<style>${style}</style>`);
    expect(html).toContain('<span class="mark" aria-hidden="true">SR</span><b>Sam Rider</b>');
    expect(html).toContain('Riding with <a href="https://hill.example/" rel="noopener noreferrer">Hill Climbers</a></p><h1>Sam Rider</h1><p>Riding for a cure</p><p class="quiet">Riding for the children’s ward</p>');
    expect(html).toContain('<div class="pic"><img src="https://images.example/sam.jpg"'); // the person's photo leads
    expect(html).toContain('<h2>My story</h2><p>It began in spring.</p>');
    expect(html).toContain('<div class="shot"><img src="https://images.example/team-0.jpg" alt="" loading="lazy"'); // a team picture beside the story
    expect(html).toContain('<p class="quiet">We ride every Saturday.</p>');
    expect(html).not.toMatch(/join\.example|give\.example\/hill|Join our team|Donate|Ride with Hill/); // the team's own links are not used here
    // Plenty of photos of their own: the gallery is theirs alone.
    expect(html.match(/<li><a href="https:\/\/images\.example\/ride-\d+\.jpg" rel="noopener noreferrer" aria-label="Open photo"><img src="[^"]+" alt="" loading="lazy"/g)?.length).toBe(12);
    expect(html).not.toContain('ride-12.jpg');
    expect(html).toContain('<h2>Photos</h2><ul class="gallery">');
    expect(html).not.toMatch(/team-[1-5]\.jpg|class="cap"/);
    // A few of their own: the team's pictures fill the band, shown and not linked, with the team named once beneath.
    const some = renderPersonPage({ ...projection, photos: photos.slice(0, 2), theme: full }, HOLDER, 'sam-rider').html;
    expect(some).toContain('<h2>Photos</h2><ul class="gallery">');
    expect(some.match(/<li><span><img src="https:\/\/images\.example\/team(-\d)?\.jpg" alt="" loading="lazy"/g)?.length).toBe(4);
    expect(some).toContain('<p class="cap">Some photos from <a href="https://hill.example/" rel="noopener noreferrer">Hill Climbers</a></p>');
    expect(some).not.toMatch(/team-[45]\.jpg/); // four team pictures at most are read
    expect(some).not.toMatch(/<a [^>]*href="https:\/\/images\.example\/team/);
  });
  it('still looks finished with little: the team’s pictures make the photo band', () => {
    const sparse = { person: HOLDER, shown_name: 'Sam Rider', headline: 'great mountain ride', why_i_ride: 'Happy Place', goal: 'Survive', photo: 'https://images.example/drawing.png',
      theme: { ...theme, images: ['https://images.example/team-0.jpg', 'https://images.example/team-1.jpg'] } };
    const { html } = renderPersonPage(sparse, HOLDER, 'sam-rider');
    expect(html).toContain('<h2>From our rides</h2><ul class="gallery few"><li><span><img src="https://images.example/team-0.jpg"');
    expect(html.match(/<li><span><img /g)?.length).toBe(3); // two team pictures and its banner
    expect(html).toContain('<p class="cap">Photos from <a href="https://hill.example/" rel="noopener noreferrer">Hill Climbers</a></p>');
    expect(html).toContain('<section class="white slim"><div class="wrap"><h2 class="eyebrow">My team</h2><ul class="chips"><li><a href="https://hill.example/"');
    expect(html).not.toContain('class="btn'); // no Give link of their own: no button at all
    expect(html.match(/href="https:\/\/hill\.example\/"/g)?.length).toBe(3); // the eyebrow, the caption, the chip
    // No photo of their own: the team's main picture leads, and is not repeated below.
    const noPhoto = renderPersonPage({ ...sparse, photo: undefined }, HOLDER, 'sam-rider').html;
    expect(noPhoto).toContain('<div class="pic"><img src="https://images.example/team.jpg" alt=""');
    expect(noPhoto.match(/team\.jpg/g)?.length).toBe(2); // the hero and the share image
    expect(noPhoto.match(/<li><span><img /g)?.length).toBe(2);
    expect(labelForDisplay('sam-rider')).toBe('Sam Rider');
    expect(labelForDisplay('sam')).toBe('Sam');
    expect(labelForDisplay('a--b2-')).toBe('A B2');
    const bare = renderPersonPage({ person: HOLDER }, HOLDER, 'sam-rider').html; // and with nothing at all: the label as a name
    expect(bare).toContain('<span class="mark" aria-hidden="true">SR</span><b>Sam Rider</b></span></div></header><main><div class="hero solo"><div class="say"><h1>Sam Rider</h1></div></div></main>');
    expect(bare).not.toMatch(/<section|<a /);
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
  it('keeps a malformed colour and any address that is not plain https out of the page and its style', () => {
    const neutral = renderPersonPage(projection, HOLDER, 'sam-rider').style;
    for (const color of ['red', '#fff', '#12345g', '#1234567', '#123456;}body{display:none', 'url(https://x.example/)', 7, null, ['#123456'], { a: 1 }]) {
      expect(hexColor(color)).toBeNull();
      expect(renderPersonPage({ ...projection, theme: { color } }, HOLDER, 'sam-rider').style).toBe(neutral);
    }
    expect(hexColor('#AbCdEf')).toBe('#abcdef');
    const bad = ['http://images.example/a.jpg', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '//images.example/b.jpg', 'https://u:p@images.example/c.jpg', 7, null, { url: 'https://images.example/d.jpg' }];
    const { html, style } = renderPersonPage({ ...projection, photo: null, give_link: null, teams: [],
      theme: { color: '#00aa55', banner: 'http://images.example/team.jpg', team: { name: '</style><script>alert(1)</script>', site: 'javascript:alert(1)' }, blurb: '<b>hi</b>', cause: '<i>x</i>',
        images: bad, join: 'javascript:alert(1)', give: 'http://give.example/' },
      photos: [...bad, 'https://images.example/ok.jpg', 'https://images.example/ok.jpg', 'https://images.example/x.jpg?a=1&b="><script>'] }, HOLDER, 'sam-rider');
    expect(style).toContain('--team:#00aa55;--on:#111111;--link:#2b3d47;'); // a colour too light for white paper: links fall back to ink
    expect(style).not.toMatch(/example|script|url\(/); // nothing published reaches the style but the checked colour
    expect(html).not.toMatch(/<script|javascript:|data:image|http:\/\/|<b>hi|<i>/);
    expect(html).toContain('&#60;b&#62;hi&#60;/b&#62;');
    expect(html.match(/<img /g)?.length).toBe(2); // the one good photo once, and the one whose address is escaped
    expect(html.match(/<a /g)?.length).toBe(3); // those two photos and the site; a team with no https site is named and not linked
    expect(html).toContain('href="https://images.example/x.jpg?a=1&#38;b=%22%3E%3Cscript%3E"');
    expect(html).toContain('Riding with &#60;/style&#62;&#60;script&#62;');
    expect(html).toContain('<div class="hero solo">');
    expect(html.match(/<\/style>/g)?.length).toBe(1);
    expect(renderPersonPage({ ...projection, photos: 'https://images.example/a.jpg', theme: 'blue' }, HOLDER, 'sam-rider').status).toBe(200);
  });
  it('picks text that reads on the team’s colour', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBe(1);
    expect(readableOn('#ffd200')).toBe('#111111');
    expect(readableOn('#1f3a5f')).toBe('#ffffff');
    expect(readableOn('#ffffff')).toBe('#111111');
    expect(readableOn('#000000')).toBe('#ffffff');
    for (let n = 0; n < 0x1000000; n += 0x000503) { // across the range, the chosen text always reaches AA
      const c = '#' + n.toString(16).padStart(6, '0');
      expect(contrastRatio(c, readableOn(c))).toBeGreaterThanOrEqual(4.5);
    }
    // and so does every link on white paper
    for (const c of ['#ffd200', '#1f5fa8', '#a91d22', '#00aa55']) expect(contrastRatio(/--link:(#[0-9a-f]{6})/.exec(renderPersonPage({ person: HOLDER, theme: { color: c } }, HOLDER, 'sam-rider').style)![1]!, '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });
  it('escapes every field, so nothing published can become markup', () => {
    const bad = '<script>alert(1)</script>"\'><img src=x onerror=alert(1)>';
    const { status, html } = renderPersonPage({ person: HOLDER, shown_name: bad, headline: bad, why_i_ride: bad, story: bad, goal: bad, theme: { team: { name: bad }, blurb: bad, cause: bad },
      teams: [{ name: bad, site: 'https://spokes.example/"><script>alert(1)</script>' }, { name: bad }], site: { name: bad, url: 'https://teams.example/' }, updated_at: bad }, HOLDER, 'sam-rider');
    expect(status).toBe(200);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img src=x/i);
    expect(html).not.toMatch(/onerror=alert\(1\)>/);
    expect(html).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(html.match(/<a /g)?.length).toBe(2); // the team chip and the site, each an escaped https address
    const markup = html.replace(/<style>[\s\S]*?<\/style>/, ''); // the style block has child selectors
    expect(markup.match(/</g)?.length).toBe(markup.match(/>/g)?.length); // no stray bracket anywhere, the head included
  });
  it('links and shows only https addresses', () => {
    for (const u of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>', 'http://give.example/', '//give.example/', 'https://user:pw@give.example/', 'vbscript:x', '', 7, null, 'https://' + 'a'.repeat(2100)]) expect(httpsUrl(u)).toBeNull();
    expect(httpsUrl('https://give.example/sam?x=1')).toBe('https://give.example/sam?x=1');
    const { html } = renderPersonPage({ ...projection, photo: 'javascript:alert(1)', give_link: 'javascript:alert(1)', teams: [{ name: 'The Spokes', site: 'javascript:alert(1)' }], site: { name: 'Teams', url: 'data:text/html,x' } }, HOLDER, 'sam-rider');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('class="btn');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('og:image');
    expect(html).toContain('<li><span>The Spokes</span></li>');
    expect(html).toContain('<p class="eyebrow">Riding with The Spokes</p>');
    expect(html).toContain('Made on Teams');
  });
  it('shows no Give link unless one was published, and cuts what is too long', () => {
    const { html } = renderPersonPage({ person: HOLDER, story: 'x'.repeat(20000), teams: Array(40).fill({ name: 'T' }), theme: { blurb: 'y'.repeat(2000) } }, HOLDER, 'sam-rider');
    expect(html).not.toContain('Give');
    expect(html).toContain('<h1>Sam Rider</h1>');
    expect(html.length).toBeLessThan(20000);
    expect(html.match(/y+/g)?.some((m) => m.length > 500)).toBe(false);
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
    const csp = r.headers.get('content-security-policy')!;
    expect(csp).toMatch(/^default-src 'none'; img-src https:; style-src 'sha256-[A-Za-z0-9+/]{43}='; base-uri 'none'; form-action 'none'$/);
    expect(csp).not.toMatch(/unsafe|data:|script/);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('public, max-age=60');
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await r.text();
    expect(html).toContain('<h1>Sam Rider</h1>');
    // The policy names exactly the style block this response carries, so a block with any other content would not apply.
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    expect(csp).toBe(await personPageCsp(style));
    const themed = await onPersonPage(at(`sam-rider.${DOMAIN}`), env, holds, async () => Response.json({ ...projection, theme: { color: '#ffd200' } }));
    expect(themed.headers.get('content-security-policy')).not.toBe(csp);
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
      const html = await r.text();
      expect(r.headers.get('content-security-policy')).toBe(await personPageCsp(/<style>([\s\S]*?)<\/style>/.exec(html)![1]!));
      expect(html).toContain('No page here yet');
      expect(html).not.toContain('Sam Rider');
    }
  });
  it('only reads', async () => {
    expect((await onPersonPage(at(`sam-rider.${DOMAIN}`, { method: 'POST', body: '{}' }), env, never, never)).status).toBe(405);
  });
});
