// Manual, read-only Chromium measurement. No authentication or browser profile.
import { chromium } from '@playwright/test';
import { setTimeout as pause } from 'node:timers/promises';

const sites = {
  ap1: 'https://ap1.agenticprimitives.net',
  ap3: 'https://ap3.agenticprimitives.net',
  faithnet: 'https://www.faithnet.me',
};
const usage = 'node apps/home/test/public-signin-benchmark.mjs (--public=all|ap1|ap3|faithnet OR --local=PORT) [--pairs=1..20]';
const [target, count = '--pairs=3', ...extra] = process.argv.slice(2);
const published = /^--public=(all|ap1|ap3|faithnet)$/.exec(target)?.[1];
const port = Number(/^--local=([1-9]\d{0,4})$/.exec(target)?.[1]);
if (extra.length || (!published && !(port >= 1 && port <= 65535)) || !/^--pairs=([1-9]|1\d|20)$/.test(count)) {
  console.error(usage);
  process.exit(target === '--help' && extra.length === 0 ? 0 : 2);
}
const pairs = Number(count.split('=')[1]);
const origins = !published ? ['http://127.0.0.1:' + port] :
  published === 'all' ? Object.values(sites) : [sites[published]];
const discovery = '/connect/private-agent';
const settleMs = 2200;

function allow(request, type, origin) {
  const url = new URL(request.url);
  if (url.origin !== origin || url.username || url.password || request.method !== 'GET') return false;
  if (type === 'Document') return url.href === origin + '/';
  if (type === 'Fetch' || type === 'XHR') return url.href === origin + discovery;
  if (!['Image', 'Font', 'Stylesheet', 'Script', 'Other'].includes(type)) return false;
  if (url.pathname.startsWith('/_next/static/'))
    return /\.(?:css|js|woff2?|ttf|svg|webp|png|jpe?g|ico)$/i.test(url.pathname);
  return url.href === origin + '/favicon.ico';
}

function observe() {
  navigator.sendBeacon = () => false;
  window.open = () => null;
  performance.setResourceTimingBufferSize(1500);
  const times = window.__entryTimes = { firstControlMs: null, enabledControlMs: null, privateLinkMs: null };
  const visible = el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
      rect.right > 0 && rect.left < innerWidth && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const scan = () => {
    const now = performance.now();
    if (times.enabledControlMs === null) {
      for (const el of document.querySelectorAll('button,input[type=email]')) {
        if (!/continue with|sign in|email|google|passkey|wallet|youversion/i.test(
          [el.textContent, el.placeholder, el.type, el.getAttribute('aria-label')].join(' ')) || !visible(el)) continue;
        times.firstControlMs ??= now;
        if (!el.matches(':disabled,[aria-disabled=true]') && !el.closest('[inert]')) times.enabledControlMs ??= now;
      }
    }
    if (times.privateLinkMs === null && [...document.querySelectorAll('a[href="/private-agent"]')].some(visible))
      times.privateLinkMs = now;
    if (times.enabledControlMs === null || times.privateLinkMs === null) requestAnimationFrame(scan);
  };
  requestAnimationFrame(scan);
}

async function visit(context, origin) {
  const page = await context.newPage();
  let blocked = 0, errors = 0, discoveries = 0;
  try {
    page.on('pageerror', () => errors++);
    // The usual Playwright route handler disables the HTTP cache. Intercept
    // before network dispatch through Chromium and keep cache use enabled.
    const cdp = await context.newCDPSession(page);
    cdp.on('Fetch.requestPaused', async ({ requestId, request, resourceType }) => {
      try {
        if (!allow(request, resourceType, origin)) {
          blocked++;
          return await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        }
        if (request.url === origin + discovery) discoveries++;
        await cdp.send('Fetch.continueRequest', { requestId });
      } catch { /* The tab may have closed while the command was pending. */ }
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    await page.addInitScript(observe);
    const response = await page.goto(origin + '/', { timeout: 20_000, waitUntil: 'load' });
    if (response?.status() !== 200 || page.url() !== origin + '/') return null;
    await page.waitForTimeout(settleMs);
    const metrics = await page.evaluate(path => {
      const nav = performance.getEntriesByType('navigation')[0];
      const resources = performance.getEntriesByType('resource');
      const local = resources.filter(r => new URL(r.name).origin === location.origin);
      const lookup = local.filter(r => r.name === location.origin + path);
      return {
        ...window.__entryTimes,
        firstByteMs: nav.responseStart, domReadyMs: nav.domContentLoadedEventEnd, loadMs: nav.loadEventEnd,
        discoveryMs: lookup[0]?.duration ?? null, discoveryEndMs: lookup[0]?.responseEnd ?? null,
        transferBytes: local.reduce((sum, r) => sum + r.transferSize, nav.transferSize),
        cachedResources: local.filter(r => !r.transferSize && r.encodedBodySize > 0).length,
      };
    }, discovery);
    return { ...metrics, discoveries, blocked, errors };
  } catch { return null; }
  finally { await page.close().catch(() => {}); }
}

function summarize(rows) {
  const valid = rows.filter(Boolean);
  const result = { visits: rows.length, failedNavigation: rows.length - valid.length };
  for (const key of Object.keys(valid[0] ?? {})) {
    const ns = valid.map(r => r[key]).filter(Number.isFinite).sort((a, b) => a - b);
    const n = ns.length;
    const middle = n && (ns[Math.floor((n - 1) / 2)] + ns[Math.floor(n / 2)]) / 2;
    const round = value => Math.round(value * 10) / 10;
    result[key] = { n, median: n ? round(middle) : null, p95: n ? round(ns[Math.ceil(n * .95) - 1]) : null };
    if (['discoveries', 'blocked', 'errors'].includes(key)) result[key].total = ns.reduce((a, b) => a + b, 0);
  }
  return result;
}

const browser = await chromium.launch();
try {
  const groups = new Map(origins.map(origin => [origin, { cold: [], repeat: [] }]));
  for (let i = 0; i < pairs; i++) {
    for (let j = 0; j < origins.length; j++) {
      const origin = origins[(i + j) % origins.length];
      const group = groups.get(origin);
      const context = await browser.newContext({ viewport: { width: 390, height: 844 },
        isMobile: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
      try {
        await context.routeWebSocket('**/*', socket => socket.close());
        const cold = await visit(context, origin);
        group.cold.push(cold);
        await context.clearCookies();
        group.repeat.push(cold ? await visit(context, origin) : null);
      } finally { await context.close(); }
      if (published) await pause(600);
    }
  }
  const results = Object.fromEntries([...groups].map(([origin, { cold, repeat }]) =>
    [origin, { cold: summarize(cold), repeat: summarize(repeat) }]));
  console.log(JSON.stringify({ chromium: browser.version(), pairs, settleMs, results }, null, 2));
  for (const group of groups.values()) {
    if ([...group.cold, ...group.repeat].some(r => !r || r.enabledControlMs === null)) process.exitCode = 1;
  }
} finally { await browser.close(); }
