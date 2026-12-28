import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { agentsOfEmailHash } from '../../src/lib/kv-indexer';
import { faithnetNetwork, ap3Network, origin } from '@ap-home/shared/network-mandate';
import type { FnContext, KVNamespace } from '../_lib/server-broker';
import { sendEmail, emailSendingEnabled, esc } from '../_lib/email-sender';
import type { InviteCaller } from './org-invite';

const lifetime = 14 * 24 * 3600;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const key = (token: string) => 'network-invitation:saltexchange:' + hash(token);
const join = origin + '/join?community=1';
const error = (status: number, code?: string) => Response.json({ ok: false, code }, { status, headers });
const headers = { 'access-control-allow-origin': origin, 'cache-control': 'private, no-store' };

const operation = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const handle = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,124}\.me$/i.test(value);

export interface NetworkInvitationBody {
  network?: string;
  name?: string;
  email?: string;
  token?: string;
  returnUrl?: string;
  owner?: string;
  person?: string;
  operationId?: string;
}

type Context = Pick<FnContext, 'request' | 'env'>;
type Audience = { to: string } | { channel: 'message'; recipient: string };

// Only the link holder can unlock the envelope. A recipient must also prove
// control of the invited address. Reopening a link never creates an offer.
async function saveInvitation(kv: KVNamespace, person: string, name: string, audience: Audience) {
  const token = randomBytes(32).toString('hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(token, 'hex'), iv);
  const payload = cipher.update(JSON.stringify({ person, name, ...audience, until: Date.now() + lifetime * 1000 }));
  const tail = cipher.final();
  await kv.put(key(token), Buffer.concat([iv, cipher.getAuthTag(), payload, tail]).toString('base64url'), {
    expirationTtl: lifetime,
  });
  return token;
}

// Recheck the chosen account under the sender's own authority. Membership
// alone may take 15s. Share one deadline across at most two read attempts.
// No send, vault write or invitation reservation is retried here.
const targetErrors = new Set([
  'network_account_mismatch', 'network_membership_required', 'network_membership_unavailable',
  'network_account_links_unavailable', 'network_workspace_access_required', 'network_workspace_unavailable',
  'network_authority_unavailable', 'network_name_required', 'network_name_unavailable', 'network_storage_unavailable',
]);
async function checkTarget(networkHost: string, authorization: string, { owner, name, person }: NetworkInvitationBody) {
  const signal = AbortSignal.timeout(24000);
  for (let attempt = 0; ; attempt++) {
    try {
      const check = await fetch(networkHost + '/network', {
        method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
        headers: { authorization, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ owner, action: 'inviteTarget', name, person }),
        signal,
      });
      const target = await check.json().catch(() => null);
      signal.throwIfAborted();
      if (check.ok) {
        if (!target) return error(503, 'network_invite_check_unavailable');
        if (target.owner !== owner || target.person !== person || target.name !== name ||
            target.mode !== 'message' || !handle(target.senderName)) return error(409);
        return target.senderName as string;
      }
      if (check.status === 404 || check.status === 409) return error(409);
      const code = targetErrors.has(target?.code) ? target.code : undefined;
      if ([401, 403, 428, 429].includes(check.status)) return error(check.status, code);
      if (attempt || ![502, 503, 504].includes(check.status) || code === 'network_workspace_access_required')
        return error(503, code ?? 'network_invite_check_unavailable');
    } catch {
      if (signal.aborted) return error(503, 'network_invite_check_timeout');
      if (attempt) return error(503, 'network_invite_check_unavailable');
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    if (signal.aborted) return error(503, 'network_invite_check_timeout');
  }
}

// A named invitation uses the person's ordinary messaging authority. Only
// their own agent may select this route and supply the verified sender name.
async function messageInvitation({ request, env }: Context, caller: InviteCaller, body: NetworkInvitationBody) {
  const { owner, person, name, operationId } = body;
  const authorization = request.headers.get('authorization');
  if (!authorization || !/^Bearer \S+$/.test(authorization)) return error(401);
  if (owner !== caller.person) return error(403);
  if (
    body.returnUrl !== join ||
    body.email !== undefined ||
    !handle(name) ||
    typeof person !== 'string' ||
    !/^0x[0-9a-f]{40}$/.test(person) ||
    /^0x0+$/.test(person) ||
    person === owner ||
    !operation(operationId)
  )
    return error(400);

  const kv = env.AUTH_CODES;
  const sent = () => Response.json({ ok: true, delivery: 'message' }, { headers });
  const unconfirmed = () => error(502, 'network_messaging_unconfirmed');
  const options = { method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit' } as const;
  const id = 'network-invite:' + hash(JSON.stringify([owner, person, name, operationId]));
  const site = [faithnetNetwork,ap3Network].find(s => s.home === new URL(request.url).origin);
  if (!site) return error(403);
  const senderName = await checkTarget(site.runtime, authorization, body);
  if (typeof senderName !== 'string') return senderName;
  const storageError = () => error(503, 'network_invite_storage_unavailable');
  try {
    // One send attempt per operation, even across concurrent requests.
    // Remember only a short-lived opaque key and an acknowledgement bit.
    if (!kv.incr) return storageError();
    if ((await kv.incr(id, lifetime)) !== 1) return (await kv.get(id + ':sent')) ? sent() : unconfirmed();
    const token = await saveInvitation(kv, owner, senderName, { channel: 'message', recipient: person }).catch(
      async (cause) => {
        await kv.delete(id);
        throw cause;
      }
    );
    const url = join + '#connect=' + token;
    const bodyText = `${senderName} would like to connect with you in Salt Exchange. Sign in as ${name} to review this invitation. If you’re new, a steward reviews your membership first. You both choose whether to connect. This link is valid for 14 days.\n\n${url}`;
    try {
      const result = await fetch(site.runtime + '/interactions/' + owner + '/messaging.send', {
        ...options,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session: authorization.slice(7),
          recipient: person,
          operationId: id,
          subject: 'An invitation to connect in Salt Exchange',
          bodyText,
        }),
        signal: AbortSignal.timeout(20000),
      });
      const delivery = await result.json();
      if (
        (result.ok &&
          delivery?.ok === true &&
          typeof delivery.messageId === 'string' &&
          delivery.messageId.length > 0) ||
        (delivery?.delivered === true && delivery.code === 'sender_copy_unrecorded')
      ) {
        await kv.put(id + ':sent', '1', { expirationTtl: lifetime }).catch(() => undefined);
        return sent();
      }
      // Only clear the attempt on an explicit refusal before delivery. A
      // timeout after the recipient saved their copy must leave it usable.
      if (result.status === 409 && delivery?.delivered !== true) {
        const approval = delivery?.code === 'wire_absent' || delivery?.code === 'recipient_not_in_wire';
        const renewal = delivery?.code === 'session_leaf_required' || (!delivery?.code && !delivery?.retryable &&
          typeof delivery?.error === 'string' &&
          /^(session_leaf_required|no interactions grant|interactions grant is stale|interactions storage not enabled)(?:$|\s*[—–:-])/i.test(delivery.error));
        if (approval || renewal) {
          await Promise.all([kv.delete(key(token)), kv.delete(id)]);
          return error(409, approval ? 'network_messaging_approval_required' : 'network_messaging_renewal_required');
        }
      }
      if (result.status === 503 && delivery?.code === 'recipient-audit-unrecorded' &&
          delivery.retryable === true && delivery.delivered !== true) {
        await Promise.all([kv.delete(key(token)), kv.delete(id)]);
        return error(503, 'network_messaging_recipient_unavailable');
      }
      return unconfirmed();
    } catch {
      return unconfirmed();
    }
  } catch {
    return storageError();
  }
}

export async function networkInvitation({ request, env }: Context, caller: InviteCaller, body: NetworkInvitationBody) {
  if (caller.clientId !== 'saltexchange' || request.headers.get('origin') !== origin) return error(403);
  const kv = env.AUTH_CODES;
  if (body.network === 'message') return messageInvitation({ request, env }, caller, body);
  if (body.network === 'review') {
    const token = body.token;
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return error(400);
    const raw = await kv.get(key(token));
    if (!raw) return error(410);
    try {
      const bytes = Buffer.from(raw, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(token, 'hex'), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const invite = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
      if (!(invite.until > Date.now())) return error(410);
      if (invite.person === caller.person) return error(403);
      if (invite.channel === 'message') {
        if (caller.person !== invite.recipient) return error(403);
        return Response.json({ ok: true, name: invite.name, person: invite.person, channel: 'message' }, { headers });
      }
      if (!(await agentsOfEmailHash(kv as never, invite.to)).includes(caller.person)) return error(403);
      return Response.json({ ok: true, name: invite.name, person: invite.person }, { headers });
    } catch {
      return error(503);
    }
  }
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const name = body.name;
  if (
    body.network !== 'invite' ||
    body.returnUrl !== join ||
    !handle(name) ||
    email.length > 254 ||
    !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(email)
  )
    return error(400);
  // Older clients supplied neither owner nor operationId. New attempts are
  // bound to the signed-in account and normalized address across retries.
  const { owner, operationId } = body;
  if (owner !== undefined && owner !== caller.person) return error(403);
  if ((owner !== undefined || operationId !== undefined) && (!operation(operationId) || !owner)) return error(400);
  const id = operationId ? 'network-mail:' + hash(JSON.stringify([caller.person, email, operationId])) : null;
  const sent = () => Response.json({ ok: true, delivery: 'sent' }, { headers });
  const uncertain = () => error(502, 'network_email_unconfirmed');
  const unavailable = () => error(503, 'network_email_unavailable');
  const storage = () => error(503, 'network_invite_storage_unavailable');
  if (!emailSendingEnabled(env)) return unavailable();
  if (id) {
    if (!kv.incr) return storage();
    try {
      if ((await kv.incr(id, lifetime)) !== 1)
        return (await kv.get(id + ':sent')) === '1' ? sent() : uncertain();
    } catch {
      // A retry may be checking an earlier delivery. Don't claim it failed.
      return uncertain();
    }
  }
  const release = async () => {
    if (id) await kv.delete(id).catch(() => undefined);
  };
  const token = await saveInvitation(kv, caller.person, name, { to: hash(email) }).catch(() => null);
  if (!token) {
    await release();
    return storage();
  }
  // The sender's display name is only a hint until on-chain resolution
  // matches the authenticated sender. Never place unverified names in mail.
  const url = join + '#connect=' + token;
  const subject = 'An invitation to connect in Salt Exchange';
  const text =
    'Join the Salt Exchange community with this email address. Sign in or choose a .me name for your personal agent. If you’re new, a steward reviews your access request. Once you have access, reopen this email to review who invited you. You both choose whether to connect. This link is valid for 14 days.';
  const delivery = await sendEmail(env, {
    to: email,
    signal: AbortSignal.timeout(35000),
    subject,
    text: text + '\n\n' + url,
    html:
      '<div style="max-width:480px;font:16px/1.5 system-ui,sans-serif;color:#182f38"><h2>Salt Exchange</h2><p>' +
      esc(text) +
      '</p><a style="display:inline-block;background:#176b59;color:#fff;padding:10px 18px;border-radius:8px" href="' +
      esc(url) +
      '">Review invitation</a></div>',
  }).catch(() => null);
  if (delivery?.ok) {
    if (id) await kv.put(id + ':sent', '1', { expirationTtl: lifetime }).catch(() => undefined);
    return sent();
  }
  // Keep an unconfirmed link usable. A repeated operation can check for
  // acknowledgement without sending a second copy or creating another link.
  if (!delivery?.failure || delivery.failure === 'unconfirmed') return uncertain();
  await kv.delete(key(token)).catch(() => undefined);
  await release();
  if (delivery.failure === 'rate_limited') return error(429, 'network_invite_rate_limited');
  if (delivery.failure === 'unavailable') return unavailable();
  return error(502, 'network_email_rejected');
}
