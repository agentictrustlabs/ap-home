// The Interactions object has already checked its own principal. This transport
// only accepts the selected account's HttpOnly session on its issuing Home.
import { addr, sessionParts } from '@ap-home/shared/private-agent';
import type { PersonAskModelEnv } from './person-ask-model.js';
import { handlePersonMemory, isMemoryOp } from './person-memory.js';
import { personHomeOf, memberCommand, personAskCommand, checkedPersonReply, personCommand, type PersonAccessGate } from '@ap-home/shared/person-access';

interface PersonEnv extends PersonAskModelEnv {
  FEDERATED_HOME_ORIGIN?: string;
  CHAIN_ID?: string;
  ESTATE_ID?: string;
  RESERVED_ESTATE_MEMBER?: string;
  PERSON_ACCESS?: PersonAccessGate;
}
const cookie = '__Host-ap-private=';
const limit = 320 * 1024;
const ops = new Set(['profile.status', 'profile.open', 'profile.prepare', 'profile.enable', 'profile.disable',
  'record.get', 'record.put', 'memory.list', 'memory.remember', 'memory.forget', 'person.list', 'personal.record', 'personal.grant', 'person.ask', 'person.confirm', 'member.check', 'member.prepare', 'member.issue']);

export const selectsPersonSession = (r: Request) => r.headers.has('x-home-private') || r.headers.has('x-home-agent');
const respond = (value: unknown, status = 200) => Response.json(value, {
  status, headers: { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' },
});
export const personAuditFailure = (performed: boolean) =>
  respond({ ok: false, error: performed ? 'effect_uncertain' : 'audit_unavailable' }, 503);
export const refusePerson = () => respond({ ok: false, error: 'person_interaction_unavailable' }, 403);

function sessionFor(request: Request, env: PersonEnv, principal: string, op: string) {
  const h = request.headers, url = new URL(request.url), origin = personHomeOf(env)?.iss;
  if (!origin || env.FEDERATED_HOME_ORIGIN !== origin ||
      !env.PERSON_ACCESS || request.method !== 'POST' || !ops.has(op) || !addr.safeParse(principal).success ||
      url.pathname !== '/interactions/' + principal + '/' + op || url.search || h.get('origin') !== origin ||
      (h.has('sec-fetch-site') && h.get('sec-fetch-site') !== 'same-origin') || h.has('authorization') ||
      h.get('content-type') !== 'application/json' || h.get('x-home-private') !== 'reserved-v1' ||
      h.get('x-home-agent') !== principal || Number(h.get('content-length')) > limit) return null;
  const cookies = (h.get('cookie') ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(cookie));
  if (cookies.length !== 1) return null;
  const parts = sessionParts.safeParse(cookies[0]!.slice(cookie.length).split('.'));
  return parts.success && parts.data[0] === principal ? parts.data : null;
}

// Bound the body before forwarding and auditing, including chunked uploads.
// Forward only the selected cookie, never the rest of Home's session cookies.
export async function forwardPerson(request: Request, env: PersonEnv, principal: string, op: string,
  send: (request: Request) => Promise<Response>) {
  try {
    const parts = sessionFor(request, env, principal, op);
    const stream = request.body?.getReader();
    if (!parts || !stream) return refusePerson();
    const bytes = new Uint8Array(limit);
    let size = 0;
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      if (value.length > limit - size) { void stream.cancel(); return refusePerson(); }
      bytes.set(value, size);
      size += value.length;
    }
    const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
    return send(new Request('https://do/interactions/' + principal + '/' + op, {
      method: 'POST', headers: { origin: personHomeOf(env)!.iss, 'content-type': 'application/json', cookie: cookie + parts.join('.'),
        'x-home-agent': principal, 'x-home-private': 'reserved-v1' }, body,
    }));
  } catch { return refusePerson(); }
}

export async function handlePersonInteraction(request: Request, env: PersonEnv, principal: string, op: string) {
  try {
    const parts = sessionFor(request, env, principal, op);
    const origin = personHomeOf(env)?.iss;
    if (!parts || !origin || !env.PERSON_ACCESS) return refusePerson();
    const [agent, session] = parts;
    const body = await request.json<Record<string, unknown>>();
    if (!body || typeof body !== 'object' || Array.isArray(body) || 'op' in body) return refusePerson();
    if (op === 'member.check' || op === 'member.prepare' || op === 'member.issue') {
      const input = memberCommand.parse({ ...body, op });
      const { handleEstateMember } = await import('./person-estate-member.js');
      const reply = await handleEstateMember(env, { iss:origin, chainId:Number(env.CHAIN_ID),agent,session },input);
      if (!reply || JSON.stringify(reply).toLowerCase().includes(session.slice(2))) return refusePerson();
      return respond(reply);
    }
    if (isMemoryOp(op)) {
      const reply = await handlePersonMemory(env.PERSON_ACCESS, { iss: origin, chainId: Number(env.CHAIN_ID), agent, session }, op, body);
      if (!reply || JSON.stringify(reply).toLowerCase().includes(session.slice(2))) return refusePerson();
      return respond(reply);
    }
    if (op === 'person.ask' || op === 'person.confirm') {
      const input = personAskCommand.parse({ ...body, op });
      const { runPersonAsk } = await import('./person-ask.js');
      const context = { iss: origin, chainId: Number(env.CHAIN_ID), agent, session };
      const reply = await runPersonAsk(env, context, input);
      if (!reply || JSON.stringify(reply).toLowerCase().includes(session.slice(2))) return refusePerson();
      return respond(reply);
    }
    const command = personCommand.parse({ ...body, op });
    if (command.op === 'personal.grant') {
      const a = command.command;
      if ((a.action === 'delegate' && a.delegate === agent) || (a.action === 'read' && a.owner === agent)) return refusePerson();
    }
    const raw = await env.PERSON_ACCESS.interact({ iss: origin, chainId: Number(env.CHAIN_ID), agent, session, command });
    const reply = checkedPersonReply(command, raw);
    if (!reply || JSON.stringify(reply).toLowerCase().includes(session.slice(2))) return refusePerson();
    const now = Math.floor(Date.now() / 1000);
    if ('op' in reply) {
      if (reply.op === 'profile.prepare' && (reply.grant.owner !== agent || reply.grant.iss !== origin ||
          reply.grant.chainId !== Number(env.CHAIN_ID) || reply.grant.expires <= now)) return refusePerson();
      if ('expires' in reply && reply.expires !== null && (reply.expires <= now || reply.expires > now + 900)) return refusePerson();
      if (reply.op === 'personal.grant' && reply.result.action === 'read' && !reply.result.displayName.trim()) return refusePerson();
      if (reply.op === 'personal.grant' && reply.result.action === 'delegate' &&
          (reply.result.record.expires <= now || reply.result.record.expires > now + 900)) return refusePerson();
    }
    return respond(reply);
  } catch { return refusePerson(); }
}
