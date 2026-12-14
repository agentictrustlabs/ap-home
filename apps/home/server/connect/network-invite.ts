import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { agentsOfEmailHash } from '../../src/lib/kv-indexer';
import { origin } from '@ap-home/shared/network-mandate';
import type { FnContext } from '../_lib/server-broker';
import { sendEmail, emailSendingEnabled, esc } from '../_lib/email-sender';
import type { InviteCaller } from './org-invite';

const lifetime = 14 * 24 * 3600;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const key = (token: string) => 'network-invitation:saltexchange:' + hash(token);
const join = origin + '/join?community=1';
const error = (status: number) => Response.json({ ok: false }, { status, headers });
const headers = { 'access-control-allow-origin': origin, 'cache-control': 'private, no-store' };

// Only the link holder can unlock this temporary envelope, and only a
// verified recipient can see its contents. No graph, access grant or
// invitation history is written here. Reopening never creates an offer.
export async function networkInvitation(
  { request, env }: Pick<FnContext, 'request' | 'env'>,
  caller: InviteCaller,
  body: { network?: string; name?: string; email?: string; token?: string; returnUrl?: string }
) {
  if (caller.clientId !== 'saltexchange' || request.headers.get('origin') !== origin) return error(403);
  const kv = env.AUTH_CODES;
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
      if (invite.person === caller.person || !(await agentsOfEmailHash(kv as never, invite.to)).includes(caller.person))
        return error(403);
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
    typeof name !== 'string' ||
    !/^[a-z0-9][a-z0-9._-]{0,124}\.me$/i.test(name) ||
    email.length > 254 ||
    !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(email)
  )
    return error(400);
  if (!emailSendingEnabled(env)) return Response.json({ ok: true, delivery: 'logged' }, { headers });
  const token = randomBytes(32).toString('hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(token, 'hex'), iv);
  const payload = cipher.update(
    JSON.stringify({ person: caller.person, name, to: hash(email), until: Date.now() + lifetime * 1000 })
  );
  const tail = cipher.final();
  await kv.put(key(token), Buffer.concat([iv, cipher.getAuthTag(), payload, tail]).toString('base64url'), {
    expirationTtl: lifetime,
  });
  // The sender's display name is only a hint until on-chain resolution
  // matches the authenticated sender. Never place unverified names in mail.
  const url = join + '#connect=' + token;
  const subject = 'An invitation to connect in Salt Exchange';
  const text =
    'Join the Salt Exchange community with this email address. Sign in or choose a .me name for your personal agent. If you’re new, a steward reviews your access request. Once you have access, reopen this email to review who invited you. You both choose whether to connect. This link is valid for 14 days.';
  const delivery = await sendEmail(env, {
    to: email,
    subject,
    text: text + '\n\n' + url,
    html:
      '<div style="max-width:480px;font:16px/1.5 system-ui,sans-serif;color:#182f38"><h2>Salt Exchange</h2><p>' +
      esc(text) +
      '</p><a style="display:inline-block;background:#176b59;color:#fff;padding:10px 18px;border-radius:8px" href="' +
      esc(url) +
      '">Review invitation</a></div>',
  }).catch(() => null);
  if (!delivery?.ok) {
    await kv.delete(key(token));
    return error(502);
  }
  return Response.json({ ok: true, delivery: 'sent' }, { headers });
}
