// Spec 470. Only the Home's own button can opt into the Google private ceremony. That button is also on the page an app
// opens: the app's request waits in the tab (lib/app-return.ts) and never travels through this sign-in.
// The organization review, account-link and connector paths cannot.
import { PERSON_HOMES } from '@ap-home/shared/person-access';
import { addr, googleSubject, type PrivateAgentLogin } from '@ap-home/shared/private-agent';
import type { EvidenceLink } from '@agenticprimitives/identity-directory';
import type { CanonicalAgentId } from '@agenticprimitives/types';
import { sha256, stringToHex } from 'viem';
import { CHAIN_ID } from '../../../src/lib/chain';
import { isHomeAgent } from '../../../src/lib/home-locator';
import { isTombstone, liveLinks } from '../../../src/lib/kv-indexer';
import { isAllowedIssuerHost, resolveOrigin } from '../../_lib/origin';
import { openGooglePrivateAgent } from '../../_lib/private-agent';
import { privateChoice, privateFailure, privateNonce, privateScope, reservationState } from '../../_lib/private-sign-in';
import { retiredFacet } from '../../_lib/retired-facet';
import type { FnContext } from '../../_lib/server-broker';

/** This Home's own address, where a person can work before deployment; elsewhere this path refuses. */
const home = PERSON_HOMES.find(h => h.chainId === CHAIN_ID)?.iss ?? '';
const callback = home + '/oidc/google/callback';
export const audience = 'demo-sso';
export const provider = 'https://accounts.google.com';
const marker = 'personal-v1';
/** The same browser and provider checks, for a person who chose to deploy the account they already use (setup.ts). */
export const SETUP = 'setup-v1';
const browserCookie = '__Host-ap-google=';
const hash = (text: string) => sha256(stringToHex(text));
const now = () => Math.floor(Date.now() / 1000);

export function personalGoogleConfigured({ request, env }: FnContext): boolean {
  try {
    const url = new URL(request.url);
    return !!home && !!env.PRIVATE_AGENT_GATE && typeof env.AUTH_CODES?.take === 'function' &&
      !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URI === callback && (env.DEMO_SSO_AUD ?? audience) === audience &&
      resolveOrigin(request, env) === home && url.origin === home && isAllowedIssuerHost(url.host, env);
  } catch { return false; }
}

function configured(ctx: FnContext) {
  const { request } = ctx;
  return personalGoogleConfigured(ctx) && request.method === 'GET' && !privateChoice(request) && !request.headers.has('authorization') &&
      !request.headers.has('x-home-return') && !request.headers.has('x-home-agent') &&
      request.headers.get('sec-fetch-mode') === 'navigate' && request.headers.get('sec-fetch-dest') === 'document';
}

type Login = { state: string; authUrl: string; codeVerifier: string; nonce: string };
export async function startPersonalGoogle(ctx: FnContext, login: Login) {
  const { request, env } = ctx, url = new URL(request.url), params = url.searchParams;
  if (!configured(ctx) || !privateScope(ctx, true) || url.pathname !== '/oidc/google/start' ||
      request.headers.get('sec-fetch-site') !== 'same-origin' || request.headers.get('sec-fetch-user') !== '?1' ||
      [...params].length !== 3 || params.get('home') !== marker || params.get('aud') !== audience ||
      params.get('redirect_uri') !== home + '/') return privateFailure();
  return new Response(null, { status: 302, headers: {
    location: login.authUrl, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'set-cookie': await bindBrowser(ctx, login, { home: marker }),
  } });
}

/** Keep the attempt for this browser alone; answers the cookie that proves it on the return. */
export async function bindBrowser({ env }: FnContext, login: Login, purpose: { home: string; setup?: string }) {
  const { state, codeVerifier, nonce } = login;
  const secret = privateNonce();
  // A host-only, HttpOnly random marker. Siblings cannot plant a cookie and a
  // copied state or callback URL does not disclose the original browser proof.
  await env.AUTH_CODES.put('oidc:' + state, JSON.stringify({
    ...purpose, client: env.GOOGLE_CLIENT_ID, expires: now() + 600, aud: audience, rpRedirect: home + '/',
    codeVerifier, nonce, browser: hash(state + ':' + secret),
  }), { expirationTtl: 600 });
  return browserCookie + secret + '; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax';
}

type PersonalState = {
  setup?: string;
  home?: string; browser?: string; client?: string; expires?: number;
  aud: string; rpRedirect?: string; codeVerifier: string; nonce: string;
};
export function personalGoogleReturn(ctx: FnContext, state: string, stash: PersonalState): boolean {
  const { request, env } = ctx, url = new URL(request.url), params = url.searchParams;
  const cookies = (request.headers.get('cookie') ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(browserCookie));
  const secret = cookies[0]?.slice(browserCookie.length);
  return !!(configured(ctx) && url.pathname === '/oidc/google/callback' &&
    Object.keys(stash).sort().join() === 'aud,browser,client,codeVerifier,expires,home,nonce,rpRedirect' + (stash.home === SETUP ? ',setup' : '') &&
    (stash.home === marker || stash.home === SETUP && /^0x[a-f0-9]{64}$/.test(String(stash.setup))) && stash.client === env.GOOGLE_CLIENT_ID && stash.aud === audience && stash.rpRedirect === home + '/' &&
    typeof stash.expires === 'number' && Number.isSafeInteger(stash.expires) && stash.expires > now() && stash.expires <= now() + 600 &&
    /^[\w-]{32}$/.test(state) && typeof stash.nonce === 'string' && /^[\w-]{32}$/.test(stash.nonce) &&
    typeof stash.codeVerifier === 'string' && /^[\w-]{43}$/.test(stash.codeVerifier) &&
    [...params.keys()].every(k => ['state','code','iss','scope','authuser','prompt','hd','error','error_description','error_uri'].includes(k)
      && params.getAll(k).length === 1) && (!params.has('iss') || params.get('iss') === provider) &&
    cookies.length === 1 && secret && /^0x[a-f0-9]{64}$/.test(secret) && stash.browser === hash(state + ':' + secret));
}

export function googlePrincipal(p: { iss: string; sub: string; emailVerified: boolean }) {
  return p.iss === provider && googleSubject.safeParse(p.sub).success && p.emailVerified === true;
}

/** The ordinary linked-account resolver tolerates old and ambiguous records.
 * Reservation must not reinterpret one of these records as a new credential.
 *
 * Answers `null` when the subject may not open `agent`. Otherwise it answers the homes its older records name that
 * nobody can use: a first sign-in before the estate's contracts were replaced recorded an address derived from the old
 * contracts. Such a record is history when nothing was ever deployed or reserved there, or when the account is bound to
 * the earlier contracts. A record that names a live or reserved home is still a conflict. */
export async function supersededLinks(ctx: Pick<FnContext, 'env'>, sub: string, agent: string): Promise<CanonicalAgentId[] | null> {
  const { env } = ctx, key = provider + '#' + sub;
  const [rotation, raw] = await Promise.all([
    env.AUTH_CODES.get('rotation:' + key), env.AUTH_CODES.get('facet:oidc:' + key),
  ]);
  if (rotation !== null && rotation !== '0') return refused('rotation');
  if (raw === null) return [];
  const parsed = JSON.parse(raw);
  const links: EvidenceLink[] = Array.isArray(parsed) ? parsed : [parsed];
  if (!links.length || !links.every(l => l && (isTombstone(l) || l.ref === 'kv-oidc' && l.assurance === 'asserted'))) return refused('link-record');
  const others = [...new Set(liveLinks(links).map(l => l.agent).filter(a => String(a).toLowerCase() !== agent))];
  for (const other of others) {
    const id = String(other).toLowerCase(), chain = Number(id.split(':')[1]);
    if (!isHomeAgent(id, chain)) return refused('link-record');
    if (chain !== CHAIN_ID) continue; // an account on a chain this Home no longer serves
    const status = await reservationState(ctx, { iss: home, aud: audience }, id.split(':')[2]!);
    if (status === 'reserved' || status === 'deployed' && await retiredFacet(env, other) !== true) return refused('linked-home');
  }
  return others;
}
/** Every refusal reads the same to the browser; the operator's log says which check it was, and nothing about whom. */
function refused(check: string) {
  console.warn('[google-private] refused', { check });
  return null;
}

export const googleLogin = (iss: string, agent: PrivateAgentLogin['agent'], sub: string, state: string): PrivateAgentLogin => ({
  iss, aud: audience, chainId: CHAIN_ID, agent,
  proof: { kind: 'google', iss: provider, sub, rotation: 0, nonce: hash('ap-google-login-v1:' + state) },
});

/** Called only after state is spent, PKCE and ID-token verification and
 * authenticated subject resolution. Only a confirmed deployment can continue
 * to ordinary Home. No private enrollment via an unmarked or indirect login. */
export async function routeGoogleAgent(ctx: FnContext, agent: string, direct?: { state: string; sub: string; rotation: number }) {
  try {
    if (!isHomeAgent(agent, CHAIN_ID)) return privateFailure();
    const address = agent.split(':')[2]!;
    const status = await reservationState(ctx, { iss: home, aud: audience }, address);
    if (status === 'deployed') return null;
    if (!direct || direct.rotation !== 0 || !await supersededLinks(ctx, direct.sub, agent)) return privateFailure();
    return openGooglePrivateAgent(ctx, googleLogin(home, addr.parse(address), direct.sub, direct.state));
  } catch { return privateFailure(); }
}
