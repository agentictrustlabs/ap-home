import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalWindowHeaders } from './src/lib/approval-window-headers.mjs';
import { agentWebRewrites, personPageRewrites } from './src/lib/agent-web-rewrites.mjs';

/** @type {import('next').NextConfig} */
const DEMO_A2A_URL = process.env.DEMO_A2A_URL || 'https://demo-a2a-production.richardpedersen3.workers.dev';
// spec 278 P5: the vault-key ceremony POSTs the signed VaultKeyAuthorization to demo-mcp's
// /custody/vault-key/bind. Proxy it same-origin (the demo-mcp bind route has no CORS) — same
// pattern as /a2a. Production MUST set DEMO_MCP_URL; the fallback is solo-dev convenience only.
const DEMO_MCP_URL = process.env.DEMO_MCP_URL || 'https://demo-mcp-production.richardpedersen3.workers.dev';
// spec 288 §6 — MCP DATA (`/a2a/mcp/*`) routes through the Agentic Edge (web → edge → a2a → MCP) so the edge
// signs the GatewayAssertion demo-a2a requires (DEMO_REQUIRE_GATEWAY_ASSERTION=true); auth/session/custody
// (`/a2a/*`) stay direct to demo-a2a. demo-a2a is edge-required in prod, so the Home MUST route through the
// edge or `/a2a/mcp/*` writes (e.g. the profile save) 401 `gateway_assertion_required`. Defaults to the prod
// edge (matching DEMO_A2A_URL/DEMO_MCP_URL) so this works on Vercel WITHOUT a per-deploy env var; `??` lets a
// local dev DISABLE it with an explicit `DEMO_EDGE_URL=''` (then `/a2a/mcp/*` goes direct to a local demo-a2a).
const DEMO_EDGE_URL = process.env.DEMO_EDGE_URL ?? 'https://demo-edge-production.richardpedersen3.workers.dev';

// EXT-001 / EXT-009 — security headers baseline applied to every route. A strict CSP
// with nonces will land in a follow-up wave (the OIDC SPA mixes inline event handlers
// and dynamic JS that need careful nonce wiring before a `default-src 'self'` CSP
// won't break the live ceremony). The headers below close the cheap-to-deploy
// clickjacking / MIME-sniff / referrer-leak / permissions-API surfaces with no risk
// of breaking the running flows.
const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Spec 369 — the Ask listens (one utterance at a time, the agent hears it); the microphone is ours only.
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=(), payment=(), usb=()' },
  // HSTS — long max-age + includeSubDomains because the deployment is HTTPS-only on
  // *.impact-agent.me. Preload is intentionally NOT requested here (would lock the
  // apex into HTTPS-everywhere on the entire registrable, harder to back out).
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  // The broker's id_tokens / cookies should never leak via prefetch.
  { key: 'X-DNS-Prefetch-Control', value: 'off' },
  // Cross-Origin-Opener-Policy: 'same-origin' would break the popup-based OIDC flows
  // that relying apps open (the SPA at the home shares window.opener for the
  // postMessage code delivery — audit-F3 exact-origin gate). Use
  // 'same-origin-allow-popups' to keep popups working while isolating the BroadcastChannel
  // and process-spectre surfaces.
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
];

// WHAT A SEARCH ENGINE MAY INDEX (src/seo/site.ts is the list of record; robots.txt and the sitemap read it).
// A Home is private: every portal section shows a sign-in card to a visitor without a session, and the machine
// doors are not pages. Rather than trust a crawler to honour robots.txt, every route that is NOT one of the
// public three is stamped `X-Robots-Tag: noindex` — enumerated from the app directory at build time, so a
// section added tomorrow is private by construction and never indexed as "Sign in to <brand>".
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), 'app');
const PUBLIC_TOP_LEVEL = new Set(['about', 'published', 'llms.txt', 'robots.ts', 'sitemap.ts', 'icon.tsx', 'opengraph-image.tsx']);
const routeDirs = (dir) => readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name);
const privateSections = [
  ...routeDirs(APP_DIR).filter((n) => !n.startsWith('(') && !PUBLIC_TOP_LEVEL.has(n)),
  ...routeDirs(join(APP_DIR, '(portal)')),
  'a2a', // the rewrite to the runtime (not a page; never indexed)
];
const noindexHeaders = privateSections.map((section) => ({
  source: `/${section}/:path*`,
  headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
}));

// ONE canonical host. `NEXT_PUBLIC_HOME_ORIGIN` (src/lib/domain.ts) names the origin a Home is known by; when it
// is set, the other of apex/`www.` redirects to it permanently so the site indexes once. Unset ⇒ no redirect.
// Passkeys are rpId = hostname (src/lib/passkey.ts): a credential registered on the OTHER host was already unusable
// on this one; the redirect makes that host unreachable rather than half-working, which is the honest state.
const HOME_ORIGIN = (process.env.NEXT_PUBLIC_HOME_ORIGIN || '').replace(/\/$/, '');
const canonicalHostRedirects = (() => {
  if (!HOME_ORIGIN) return [];
  const host = new URL(HOME_ORIGIN).host;
  const other = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
  return [{ source: '/:path*', has: [{ type: 'host', value: other }], destination: `${HOME_ORIGIN}/:path*`, permanent: true }];
})();

const nextConfig = {
  reactStrictMode: true,
  // Vercel project settings ask for `dist` (Vite leftover). Keep `.next` locally.
  distDir: process.env.VERCEL ? 'dist' : '.next',
  // Workspace packages are symlinked from the monorepo; transpile them so Next
  // bundles their (ESM) source/dist consistently across server + client.
  // EXT-004: the list grows with every consumed package; a future cleanup wave
  // collapses thin wrappers (EXT-003) which will shrink this list naturally.
  // `@ap-federation/credential-request` ships TypeScript source that names its modules `./x.js`, as Node's own rules ask.
  webpack: (config) => {
    config.resolve.extensionAlias = { ...config.resolve.extensionAlias, '.js': ['.ts', '.tsx', '.js'] };
    return config;
  },
  transpilePackages: [
    // the product-shared module ships TypeScript source (spec 399 §4); Next transpiles it like the workspace packages
    '@ap-home/shared',
    '@ap-federation/credential-request',
    '@agenticprimitives/types',
    '@agenticprimitives/connect',
    '@agenticprimitives/connect-auth',
    '@agenticprimitives/agent-account',
    '@agenticprimitives/agent-naming',
    '@agenticprimitives/agent-profile',
    '@agenticprimitives/agent-relationships',
    '@agenticprimitives/delegation',
    '@agenticprimitives/identity-directory',
    '@agenticprimitives/identity-directory-adapters',
  ],
  // V1 parity with the Vite dev proxy + the Pages `/a2a/*` proxy: forward the
  // relayer calls to demo-a2a (strip the `/a2a` prefix). V2 replaces this with a
  // real Route Handler (`app/a2a/[...path]/route.ts`).
  // EXT-009: the hardcoded fallback hits a worker owned by an individual contributor;
  // production deployments MUST set `DEMO_A2A_URL` explicitly. The fallback is
  // retained only for solo-dev convenience and is not part of the deployment surface.
  async rewrites() {
    // A person's public page answers at "/" of their own host, where the Home's own page would otherwise win: it is
    // the one rule that must be read before the files. No build input ⇒ no rule, and the plain list Next always had.
    const personPages = personPageRewrites(process.env.NEXT_PUBLIC_CONNECT_DOMAIN, process.env.NEXT_PUBLIC_PERSON_PAGES_CLIENT);
    const afterFiles = [
      ...agentWebRewrites(process.env.NEXT_PUBLIC_AGENT_WEB_ZONE),
      // spec 288 §6 — MCP DATA through the edge when required (matched BEFORE the general /a2a rule). The edge
      // matches `/mcp/*` → demo-a2a; the assertion binds the same path demo-a2a verifies.
      ...(DEMO_EDGE_URL
        ? [{ source: '/a2a/mcp/:path*', destination: `${DEMO_EDGE_URL}/mcp/:path*` }]
        : []),
      ...[['status','issuer/status'],['configuration','issuer/configuration'],['register','issuer/register'],['a2a','a2a']].map(([source,target])=>({source:'/wallet-issuer/'+source,destination:'https://myorgwallet-a2a-faithnet.richardpedersen3.workers.dev/'+target})),
      ...(DEMO_EDGE_URL ? [{ source:'/wallet-agent/:handle',destination:`${DEMO_EDGE_URL}/api/a2a/:handle` }] : []),
      // The Salt mandate binds this exact estate. Keep the approval endpoint
      // on that runtime even when the standard proxy uses a workers.dev alias.
      { source: '/a2a/presence/network-consent', has: [{ type: 'host', value: '(?:www[.])?faithnet[.]me' }],
        destination: 'https://a2a.faithnet.io/presence/network-consent' },
      { source: '/a2a/:path*', destination: `${DEMO_A2A_URL}/:path*` },
      // spec 278 P5 — vault-key ceremony → demo-mcp (server-side proxy; dodges CORS on /bind). NOT a data read.
      { source: '/mcp-bind/:path*', destination: `${DEMO_MCP_URL}/:path*` },
    ];
    return personPages.length ? { beforeFiles: personPages, afterFiles, fallback: [] } : afterFiles;
  },
  async redirects() {
    // "Contacts" is called "Friends" now. `/contacts` stays a door so an app's one-question window
    // (`/contacts?add=…&from=<app>`) and old bookmarks still land; Next carries the query across.
    return [...canonicalHostRedirects,
      { source: '/friends', has: [{ type: 'query', key: 'app', value: 'saltexchange' }, { type: 'query', key: 'network', value: '1' }],
        destination: '/approve-networking?app=saltexchange', permanent: false },
      { source: '/contacts', destination: '/friends', permanent: false }];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
      ...noindexHeaders,
      // Remote-signer arrival (?signer=remote&opener=<allowlisted> on the front door only): the
      // opener relationship IS the transport — the relying app's tab holds the demo persona's key
      // and signs over postMessage (src/lib/remote-signer.ts, exact-origin gated). COOP
      // 'same-origin-allow-popups' would put this popup in a new browsing-context group and sever
      // window.opener, so the bridge could never arm. Scope: the root document with that exact
      // query only; every other route keeps the strict baseline.
      {
        source: '/',
        has: [{ type: 'query', key: 'signer', value: 'remote' }],
        headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'unsafe-none' }],
      },
      // A Studio workspace's endpoint authorization (delegation_template=service-agent-wire, in a window its page
      // opens): the owner's proof is handed over by the page that opened the window, over postMessage, and never
      // put in a URL (components/onboarding/workspace-owner.ts, which accepts it from the registered redirect's
      // origin and matching state only). Without its opener the window can only say "Open endpoint authorization
      // from the registered workspace page" (found live on courage-classic, 2026-12-31).
      {
        source: '/',
        has: [{ type: 'query', key: 'delegation_template', value: 'service-agent-wire' }, { type: 'query', key: 'mode', value: 'popup' }],
        headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'unsafe-none' }],
      },
      // The approval windows an app opens keep their opener, so they can close themselves (src/lib/approval-window-headers.mjs).
      ...approvalWindowHeaders,
    ];
  },
};

export default nextConfig;
