// Spec 471 step 2 — an app for a person whose account is not deployed.
//   POST /connect/app-access/{prepare|approve|continue|list|withdraw}
// Only the person's own private Home session, from this origin. The gate checks the permission; this module checks that
// the app's request is one its registration allows, and hands the app a sign-in through the ordinary one-use code.
import { newAuthCode } from '@agenticprimitives/connect';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import { appAccessQuery, appAccessReply } from '@ap-home/shared/app-access';
import { sessionParts } from '@ap-home/shared/private-agent';
import { appRequestPath } from '../../src/lib/app-return';
import { CHAIN_ID } from '../../src/lib/chain';
import { clientAllowsRedirect, clientAllowsTemplate } from '../../src/lib/oidc-clients';
import { mintMarkedIdToken, RESERVED_ACCOUNT } from '../_lib/demo-provenance';
import { isAllowedIssuerHost, resolveOrigin } from '../_lib/origin';
import { resolveClient } from '../_lib/oidc-registry';
import { privateScope } from '../_lib/private-sign-in';
import { getServer, type FnContext } from '../_lib/server-broker';
import { idTokenTtl } from '../_lib/session-ttl';

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
export const refused = () => Response.json({ error: 'app_access_unavailable' }, { status: 403, headers });
const answer = (body: object) => Response.json(body, { headers });
const cookie = '__Host-ap-private=';
const CODE_SECONDS = 120;

/** The app's sign-in request, checked against its registration. Nothing in it is trusted before this. */
async function registered(env: FnContext['env'], path: unknown) {
  const kept = appRequestPath(path);
  if (!kept) return null;
  const q = new URLSearchParams(kept.slice(2)), client = await resolveClient(env, q.get('client_id')!);
  const redirect = q.get('redirect_uri')!, template = q.get('delegation_template') ?? q.get('template') ?? '';
  if (!client || client.client_id !== q.get('client_id') || !client.reserved_records || !client.ask_delegate ||
      template !== 'ask-as-me' || !clientAllowsTemplate(client, template) || !clientAllowsRedirect(client, redirect) ||
      (q.has('delegate') && q.get('delegate')!.toLowerCase() !== client.delegate.toLowerCase()) ||
      (q.has('scope') && q.get('scope')!.split(' ').some(s => !client.allowed_scopes.includes(s)))) return null;
  return { client, redirect, state: q.get('state')!, nonce: q.get('nonce') ?? undefined, popup: q.get('mode') === 'popup', challenge: q.get('code_challenge')! };
}

export async function appAccess(ctx: Pick<FnContext, 'request' | 'env'>): Promise<Response> {
  try {
    const { request, env } = ctx, url = new URL(request.url), gate = env.PRIVATE_AGENT_GATE;
    const op = /^\/connect\/app-access\/(prepare|approve|continue|list|withdraw)$/.exec(url.pathname)?.[1];
    if (!op || !gate?.apps || request.method !== 'POST' || url.search || !isAllowedIssuerHost(url.host, env) ||
        resolveOrigin(request, env) !== url.origin || !privateScope(ctx)) return refused();
    const values = (request.headers.get('cookie') ?? '').split(';').map(v => v.trim()).filter(v => v.startsWith(cookie));
    if (values.length !== 1) return refused();
    const [agent, session] = sessionParts.parse(values[0]!.slice(cookie.length).split('.'));
    if (request.headers.get('x-home-agent') !== agent) return refused();
    const raw = await request.text();
    if (raw.length > 16_384) return refused();
    const { request: path, ...body } = JSON.parse(raw) as Record<string, unknown>;
    if ('agent' in body || 'session' in body || 'op' in body) return refused();
    const forApp = op === 'prepare' || op === 'approve' || op === 'continue';
    const asked = forApp ? await registered(env, path) : null;
    if (forApp && !asked) return refused();
    const query = appAccessQuery.parse({ iss: url.origin, chainId: CHAIN_ID,
      command: { op, agent, session, ...body, ...(asked && { client_id: asked.client.client_id }) } });
    const result = appAccessReply.parse(await gate.apps(query));
    if (result.op !== op) return refused();
    if (result.op === 'list') return result.owner === agent ? answer(result) : refused();
    if (result.op === 'withdraw') return answer(result);
    // The gate and the registration must agree on the one key that may use this. Neither is enough alone.
    const key = asked!.client.ask_delegate!.toLowerCase(), id = asked!.client.client_id;
    if (result.op === 'prepare') return result.grant.owner === agent && result.grant.app === key && result.grant.client_id === id
      ? answer(result) : refused();
    if (result.owner !== agent || result.app !== key || result.client_id !== id) return refused();

    const { signer } = await getServer(env);
    const ttl = Math.min(idTokenTtl(env, id), result.expires - Math.floor(Date.now() / 1000));
    if (ttl <= 0) return refused();
    const idToken = await mintMarkedIdToken({ iss: url.origin, sub: toCanonicalAgentId(CHAIN_ID, agent), aud: id,
      nonce: asked!.nonce, ttlSeconds: ttl }, signer, RESERVED_ACCOUNT);
    const code = newAuthCode();
    await env.AUTH_CODES.put(`oidc:${code}`, JSON.stringify({
      id_token: idToken, delegation: null, org: null, profile_name: '',
      reservedAccess: { ref: result.ref, client_id: id, owner: agent, expires: result.expires },
      code_challenge: asked!.challenge, client_id: id, redirect_uri: asked!.redirect,
    }), { expirationTtl: CODE_SECONDS });
    const back = new URL(asked!.redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', asked!.state);
    back.searchParams.set('ac_iss', url.origin);
    if (asked!.popup) back.searchParams.set('ac_relay', '1');
    return answer({ redirect: back.href });
  } catch { return refused(); }
}
