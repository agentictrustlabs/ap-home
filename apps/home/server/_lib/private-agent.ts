// Dedicated credential, audience and cookie. A reserved session is never an
// AgentSession, never reaches the recognition cache and has no signing API.
import { addr, summary, command, reply, sessionParts, checkedPrivateRecordReply } from '@ap-home/shared/private-agent';
import type { PrivateAgentLogin } from '@ap-home/shared/private-agent';
import { CHAIN_ID } from '../../src/lib/chain';
import type { FnContext } from './server-broker';
import { isAllowedIssuerHost, resolveOrigin } from './origin';
import { privateScope } from './private-sign-in';

const cookie = '__Host-ap-private';
const seconds = () => Math.floor(Date.now() / 1000);
const lifetime = 900;
function result(body: object, status = 200, value?: string, ttl = 0) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    ...(value === undefined ? {} : { 'set-cookie': cookie + '=' + value +
      '; Max-Age=' + ttl + '; Path=/; Secure; HttpOnly; SameSite=Strict' }) } });
}
const refused = () => result({ error: 'Private agent unavailable. Sign in again or contact your Home.' }, 403);

function postScope(ctx: FnContext, automatic = false) {
  if (ctx.request.method !== 'POST' || new URL(ctx.request.url).search) return null;
  return privateScope(ctx, automatic);
}

/** Called only after the existing broker has authenticated the specific method. */
export async function openPrivateAgent(ctx: FnContext, input: PrivateAgentLogin, mode?: 'automatic'): Promise<Response> {
  try {
    const gate = ctx.env.PRIVATE_AGENT_GATE;
    const scope = postScope(ctx, mode === 'automatic');
    if (!scope || !gate || scope.iss !== input.iss || scope.aud !== input.aud ||
        input.chainId !== CHAIN_ID || !addr.safeParse(input.agent).success) return refused();
    const returning = ctx.request.headers.get('x-home-return');
    if (returning !== null && (mode !== 'automatic' || input.proof.kind !== 'email' ||
        (returning !== 'existing' && returning !== 'eip155:' + CHAIN_ID + ':' + input.agent) ||
        await gate.state({ iss: scope.iss, chainId: CHAIN_ID, agent: input.agent }) !== 'reserved')) return refused();
    const opened = summary.parse(await gate.open(input));
    const ttl = opened.expires - seconds();
    if (ttl < 1 || ttl > lifetime || opened.method !== input.proof.kind || opened.agent !== input.agent) return refused();
    return result({ status: 'reserved', agent: opened.agent }, 200, opened.agent + '.' + opened.session, ttl);
  } catch { return refused(); }
}

/** A returning private member must never reach automatic first-use deployment. */
export async function reservedAgentBarrier(ctx: FnContext, agent: string): Promise<Response | null> {
  try {
    const gate = ctx.env.PRIVATE_AGENT_GATE;
    if (gate === undefined) return null;
    const url = new URL(ctx.request.url);
    const iss = resolveOrigin(ctx.request, ctx.env);
    if (url.protocol !== 'https:' || iss !== url.origin || !isAllowedIssuerHost(url.host, ctx.env)) return refused();
    const address = addr.parse(agent.toLowerCase().replace(new RegExp('^eip155:' + CHAIN_ID + ':'), ''));
    const state = await gate.state({ iss, chainId: CHAIN_ID, agent: address });
    if (state === 'absent' || state === 'deployed') return null;
    if (state === 'reserved') return result({ status: 'reserved', error: 'Use private sign-in for this agent.', path: '/private-agent' }, 409);
  } catch { /* An outage must not turn into an instruction to deploy. */ }
  return refused();
}

// Bound the stream itself, including requests without a Content-Length.
export async function readPrivateJson(request: Request, limit: number) {
  const length = Number(request.headers.get('content-length'));
  if (!request.body || !Number.isSafeInteger(length) || length < 0 || length > limit) throw Error('private_body');
  const reader = request.body.getReader();
  const data = new Uint8Array(limit);
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > limit) {
      await reader.cancel();
      throw Error('private_body');
    }
    data.set(value, offset);
    offset += value.length;
  }
  const body = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset));
  return { value: JSON.parse(body) as unknown, size: Math.max(length, offset) };
}

async function parseCommand(request: Request) {
  // A save may carry 32 KiB of UTF-8, including six-byte JSON escapes.
  // Keep the small bound for everything else, including padded requests.
  const limit = request.headers.has('x-home-agent') ? 200 * 1024 : 1024;
  const { value, size } = await readPrivateJson(request, limit);
  const parsed = command.parse(value);
  if (parsed.action !== 'save' && size > 1024) throw Error('private_body');
  return parsed;
}

export async function privateAgentAction(ctx: FnContext): Promise<Response> {
  try {
    const { request, env } = ctx;
    const scope = postScope(ctx);
    if (!scope || !env.PRIVATE_AGENT_GATE) return refused();
    const values = (request.headers.get('cookie') || '').split(';').map(c => c.trim()).filter(c => c.startsWith(cookie + '='));
    if (values.length !== 1) return refused();
    const [agent, session] = sessionParts.parse(values[0]!.slice(cookie.length + 1).split('.'));
    const expected = request.headers.get('x-home-agent');
    if (expected !== null && expected !== agent) return refused();
    const action = await parseCommand(request);
    if (action.action !== 'summary' && action.action !== 'logout' && expected !== agent) return refused();
    if ((action.action === 'delegate' && action.delegate === agent) || (action.action === 'read' && action.owner === agent))
      return refused();

    const input = { agent, session, iss: scope.iss, chainId: CHAIN_ID, command: action };
    if (action.action === 'logout') {
      // Clear the local credential even when the service cannot confirm deletion.
      let confirmed = false;
      try {
        const raw = await env.PRIVATE_AGENT_GATE.act(input);
        confirmed = raw?.action === 'logout' && Object.keys(raw).length === 1;
      } catch { /* Remain unconfirmed. */ }
      return result({ action: 'logout' }, confirmed ? 200 : 403, '');
    }
    const r = reply.parse(await env.PRIVATE_AGENT_GATE.act(input));
    const now = seconds();
    const fresh = (expires: number) => expires > now && expires <= now + lifetime;
    if (r.action !== action.action || JSON.stringify(r).toLowerCase().includes(session.slice(2))) return refused();
    if ('kind' in action && !checkedPrivateRecordReply(action, r)) return refused();
    if (r.action === 'summary' && (r.chainId !== CHAIN_ID || r.agent !== agent || !fresh(r.expires) ||
        (r.method !== 'email' && r.grants.length > 0) ||
        r.grants.some(g => g.delegate === agent || !fresh(g.expires)) ||
        new Set(r.grants.map(g => g.grant)).size !== r.grants.length ||
        new Set(r.grants.map(g => g.delegate)).size !== r.grants.length)) return refused();
    if (r.action === 'delegate' && (action.action !== 'delegate' || r.record.delegate !== action.delegate ||
        !fresh(r.record.expires))) return refused();
    if (r.action === 'read' && !r.displayName.trim()) return refused();
    return result(r);
  } catch { return refused(); }
}
