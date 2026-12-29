// Draft 9. Mode is selected before authentication, never inferred from a missing
// deployment. This module has no mint, recognition, facet writer or relay.
import { setupRequested, setupBinding } from './full-home';
import { bytesToHex } from 'viem';
import type { FnContext } from './server-broker';
import { isAllowedIssuerHost, resolveOrigin } from './origin';
import { PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../../src/lib/private-sign-in';
import { CHAIN_ID } from '../../src/lib/chain';
import { isHomeAgent } from '../../src/lib/home-locator';
import { liveLinks } from '../../src/lib/kv-indexer';

export type SignInScope = { iss: string; aud: string };
type Method = 'passkey' | 'siwe-eoa';
type Context = Pick<FnContext, 'request' | 'env'>;
export const privateChoice = (r: Request) => r.headers.has(PRIVATE_SIGN_IN_HEADER) || setupRequested(r);
export const privateFailure = () => Response.json({ error: 'private_sign_in_unavailable' },
  { status: 403, headers: { 'cache-control': 'no-store' } });
export const privateNonce = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

export function privateScope({ request, env }: Context, automatic = false, linked = false): SignInScope | null {
  try {
    const url = new URL(request.url);
    const iss = resolveOrigin(request, env), aud = env.DEMO_SSO_AUD ?? 'demo-sso';
    const site = request.headers.get('sec-fetch-site'), origin = request.headers.get('origin');
    const returning = request.headers.get('x-home-return');
    const emailAnswer = automatic && request.method === 'POST' && url.pathname === '/connect/email/verify';
    if ((automatic && setupRequested(request)) || !env.PRIVATE_AGENT_GATE || !aud || request.headers.get(PRIVATE_SIGN_IN_HEADER) !== (automatic ? null : PRIVATE_SIGN_IN) ||
        (request.headers.has('authorization') && !(linked && emailAnswer)) ||
        (returning !== null && (!emailAnswer || request.headers.has('authorization') ||
          returning !== 'existing' && !isHomeAgent(returning, CHAIN_ID))) ||
        !isAllowedIssuerHost(url.host, env) || url.protocol !== 'https:' || iss !== url.origin ||
        (site !== null && site !== 'same-origin') ||
        (origin !== iss && !(request.method === 'GET' && origin === null && site === 'same-origin')) ||
        (request.method === 'POST' && request.headers.get('content-type')?.split(';')[0] !== 'application/json')) return null;
    return { iss, aud };
  } catch { return null; }
}

const challengeKey = (method: Method, id: string) => 'private-sign-in:' + method + ':' + id;
const ordinaryKey = (method: Method, id: string) => (method === 'passkey' ? 'pkchallenge:' : 'nonce:') + id;

export async function issuePrivateChallenge(ctx: Context, method: Method, automatic = false) {
  try {
    const scope = privateScope(ctx, automatic);
    if (!scope || !ctx.env.AUTH_CODES.take) return privateFailure();
    const id = method === 'passkey' ? privateNonce() : crypto.randomUUID().replace(/-/g, '');
    const setup = await setupBinding(ctx, method, id, scope);
    await ctx.env.AUTH_CODES.put(automatic ? ordinaryKey(method, id) : challengeKey(method, id), JSON.stringify({ ...scope, setup }), { expirationTtl: 300 });
    return Response.json({ ...(method === 'passkey' ? { challenge: id } : { nonce: id }), aud: scope.aud, ...(automatic && { privateAvailable: true }) },
      { headers: { 'cache-control': 'no-store' } });
  } catch { return privateFailure(); }
}
export async function takePrivateChallenge(ctx: Context, method: Method, id: string, aud: string) {
  const scope = privateScope(ctx);
  if (!scope || scope.aud !== aud || !(method === 'passkey' ? /^0x[a-f0-9]{64}$/ : /^[a-f0-9]{32}$/).test(id) ||
      await ctx.env.AUTH_CODES.take?.(challengeKey(method, id)) !== JSON.stringify({ ...scope, setup: await setupBinding(ctx, method, id, scope) })) return null;
  return scope;
}

// Ordinary directory readers may select a preferred person from several. A
// reservation must never reinterpret an old, malformed or ambiguous selection.
export async function privateFacetMatches(env: Context['env'], kind: Method | 'email', id: string, agent: string) {
  const key = kind === 'email' ? 'facet:email:' + id : 'facet:cred:' + kind + ':' + id;
  const [raw, chosen] = await Promise.all([env.AUTH_CODES.get(key),
    kind === 'email' ? null : env.AUTH_CODES.get('default-person:' + kind + ':' + id)]);
  if (raw === null) return chosen === null;
  const parsed = JSON.parse(raw);
  const links = Array.isArray(parsed) ? parsed : [parsed];
  if (!links.every(l => l && typeof l.agent === 'string' && typeof l.ref === 'string' &&
      (l.assurance === 'asserted' || l.assurance === 'unverified' && l.ref.startsWith('tombstone:')))) return false;
  const live = liveLinks(links);
  return live.length > 0 && live.every(l => l.agent === agent) && (chosen === null || chosen === agent);
}

// Existing third-party nonces use '1'. A Home-issued scoped nonce never
// changes ceremony on the way back, even during a configuration change.
export async function ordinaryChallenge(ctx: Context, method: Method, id: string, aud: string) {
  const scope = privateScope(ctx, true);
  const key = ordinaryKey(method, id);
  const kv = ctx.env.AUTH_CODES;
  if (scope && aud === scope.aud) {
    if (await kv.take?.(key) !== JSON.stringify(scope)) return false;
    return scope;
  }
  if (await kv.get(key) !== '1') return false;
  await kv.delete(key);
  return null;
}

export async function reservationState(ctx: Pick<Context, 'env'> & Partial<Context>, scope: SignInScope, agent: string) {
  const state = await ctx.env.PRIVATE_AGENT_GATE?.state({
    iss: scope.iss, chainId: CHAIN_ID, agent: agent.toLowerCase() as `0x${string}`,
  });
  if (state === 'deployed' || state === 'absent' || state === 'reserved') return state;
  throw Error('private_sign_in_unavailable');
}

export async function isReservedCandidate(ctx: Context, scope: SignInScope, agent: string) {
  return (await reservationState(ctx, scope, agent)) !== 'deployed';
}

export type PrivateMail = SignInScope & { nonce: string; setup?: string };
export async function privateMail(ctx: Context, record: { aud?: unknown; reserved?: Partial<PrivateMail>; automatic?: Partial<PrivateMail> }): Promise<PrivateMail | null> {
  const explicit = privateChoice(ctx.request);
  if (explicit ? !!record.automatic : !!record.reserved) return null;
  const scope = privateScope(ctx, !explicit, !explicit), r = explicit ? record.reserved : record.automatic;
  if (!scope || record.aud !== scope.aud || !r || r.iss !== scope.iss || r.aud !== scope.aud ||
      typeof r.nonce !== 'string' || !/^0x[a-f0-9]{64}$/.test(r.nonce)) return null;
  try {
    const setup = await setupBinding(ctx, 'email', r.nonce, scope);
    return setup === r.setup ? { ...scope, nonce: r.nonce, setup } : null;
  } catch { return null; }
}
