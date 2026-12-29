// A private Google account becomes a deployed one, by its person's choice (the email and device methods: full-home.ts).
// The person confirms with Google again. The provider's return cannot carry Home's Strict cookies, so it opens nothing:
// the verified answer is held for one use in the browser that asked, and Home's own page finishes with the private
// session that approved the deployment.
import { beginLogin, oidcFacetId } from '@agenticprimitives/connect-auth/google';
import { mintAgentSession } from '@agenticprimitives/connect';
import type { CanonicalAgentId, CredentialPrincipal } from '@agenticprimitives/types';
import { addr } from '@ap-home/shared/private-agent';
import { sha256, stringToHex } from 'viem';
import { CHAIN_ID } from '../../../src/lib/chain';
import { isHomeAgent } from '../../../src/lib/home-locator';
import { recordEmailOwner, recordOidcFacet, unlinkOidcFacet } from '../../../src/lib/kv-indexer';
import { proveSetup, setupBinding, setupRequested } from '../../_lib/full-home';
import { firstPartyPage } from '../../_lib/private-agent';
import { privateFailure, privateNonce, privateScope, reservationState } from '../../_lib/private-sign-in';
import { withRecognition } from '../../_lib/recognition';
import { getServer, type FnContext } from '../../_lib/server-broker';
import { HOME_SIGN_IN_TTL } from '../../_lib/session-ttl';
import { audience, bindBrowser, googleLogin, supersededLinks, personalGoogleConfigured, provider, SETUP } from './personal';

const cookie = '__Host-ap-google-setup=';
const lifetime = 300;
const now = () => Math.floor(Date.now() / 1000);
const held = (id: string) => 'google-setup:' + sha256(stringToHex(id));
type Held = { agent: string; sub: string; email: string | null; state: string; setup: string; expires: number };

export async function googleSetup(ctx: FnContext): Promise<Response> {
  try {
    const scope = privateScope(ctx);
    if (ctx.request.method !== 'POST' || !scope || !setupRequested(ctx.request) || !personalGoogleConfigured(ctx)) return privateFailure();
    const body = await ctx.request.json() as { action?: unknown };
    return body?.action === 'start' ? await start(ctx, scope) : body?.action === 'finish' ? await finish(ctx, scope) : privateFailure();
  } catch { return privateFailure(); }
}

async function start(ctx: FnContext, scope: { iss: string; aud: string }) {
  const login = beginLogin({ clientId: ctx.env.GOOGLE_CLIENT_ID!, redirectUri: ctx.env.GOOGLE_REDIRECT_URI!, prompt: 'select_account' });
  const setup = await setupBinding(ctx, 'google', login.state, scope);
  if (!setup) return privateFailure();
  const cookie = await bindBrowser(ctx, login, { home: SETUP, setup });
  return Response.json({ url: login.authUrl }, { headers: { 'cache-control': 'no-store', 'set-cookie': cookie } });
}

/** The callback, after the browser, PKCE and ID token checks. Nothing is recorded, issued or deployed here. */
export async function holdGoogleSetup({ env }: FnContext, agent: string, p: { sub: string; email: string | null; rotation: number; state: string; setup: string }) {
  try {
    if (!isHomeAgent(agent, CHAIN_ID) || p.rotation !== 0 || !await supersededLinks({ env }, p.sub, agent)) return privateFailure();
    const id = privateNonce();
    const { sub, email, state, setup } = p;
    await env.AUTH_CODES.put(held(id), JSON.stringify({ agent, sub, email, state, setup, expires: now() + lifetime } satisfies Held), { expirationTtl: lifetime });
    return firstPartyPage(cookie + id + '; Max-Age=' + lifetime + '; Path=/; Secure; HttpOnly; SameSite=Strict');
  } catch { return privateFailure(); }
}

async function finish(ctx: FnContext, scope: { iss: string; aud: string }) {
  const { request, env } = ctx;
  const found = (request.headers.get('cookie') ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(cookie));
  const id = found[0]?.slice(cookie.length) ?? '';
  if (found.length !== 1 || !/^0x[a-f0-9]{64}$/.test(id)) return privateFailure();
  const raw = await env.AUTH_CODES.take?.(held(id));
  if (!raw) return privateFailure();
  const { agent, sub, email, state, setup, expires } = JSON.parse(raw) as Held;
  // The session that approved is the session that finishes: the binding names it, its agent and this one Google answer.
  if (expires <= now() || await setupBinding(ctx, 'google', state, scope) !== setup) return privateFailure();
  const address = addr.parse(agent.split(':')[2]);
  await proveSetup(ctx, googleLogin(scope.iss, address, sub, state));
  const superseded = await supersededLinks(ctx, sub, agent);
  if (await reservationState(ctx, scope, address) !== 'reserved' || !superseded) return privateFailure();
  const person = agent as CanonicalAgentId;
  // The first live link is the one ordinary sign-in reads: retire the unusable ones before this home is recorded.
  for (const old of superseded) await unlinkOidcFacet(env.AUTH_CODES, provider, sub, old);
  await recordOidcFacet(env.AUTH_CODES, provider, sub, person);
  if (email) await recordEmailOwner(env.AUTH_CODES, email, person);
  const principal: CredentialPrincipal = { kind: 'oidc', id: oidcFacetId(provider, sub), assurance: 'onchain-confirmed', role: 'custody-grade' };
  const { signer } = await getServer(env);
  const token = await mintAgentSession({ sub: person, principal, assurance: 'onchain-confirmed', aud: audience, iss: scope.iss,
    ttlSeconds: HOME_SIGN_IN_TTL, rotation: 0 }, signer);
  return withRecognition(Response.json({ status: 'issued', token, via: 'google', custody: true, agent: address, setup: true },
    { headers: { 'cache-control': 'no-store' } }), { request, env }, { sub: person, principal, assurance: 'onchain-confirmed', ttlSeconds: HOME_SIGN_IN_TTL });
}
