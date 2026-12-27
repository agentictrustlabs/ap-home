// Restrict /email/send at the sending boundary, including callers outside the Home UI.
// D1 serializes the conditional insert. A consumed reservation stays spent on ambiguous delivery.
import { verifyBridgeCall, type NonceStore } from './bridge-hmac';

export async function authenticateMail(input: { request: Request; rawBody: string; secret?: string; nonces: NonceStore }) {
  if (!input.secret || input.rawBody.length > 65536) return false;
  return (await verifyBridgeCall({ ...input, secret: input.secret, expectedAudience: 'email.send' })).ok;
}

export function validMailFields(body: Record<string, unknown> | null): boolean {
  return !!body && typeof body.to === 'string' && body.to.length <= 254 && !/[\r\n\0,;]/.test(body.to) &&
    typeof body.text === 'string' && !!body.text.trim() && body.text.length <= 16384 &&
    (body.subject === undefined || (typeof body.subject === 'string' && body.subject.length <= 200 && !/[\r\n\0]/.test(body.subject))) &&
    (body.html === undefined || (typeof body.html === 'string' && body.html.length <= 49152)) &&
    (body.session === undefined || (typeof body.session === 'string' && !!body.session.trim())) &&
    (body.as === undefined || (typeof body.as === 'string' && !!body.session));
}

const reserve = `INSERT INTO outbound_mail_v1 (nonce,day,hour,recipient,sender,system)
  SELECT ?1,?2,?3,?4,?5,?6
  WHERE (SELECT COUNT(*) FROM outbound_mail_v1 WHERE day=?2 AND system=?6) < 3000
    AND (SELECT COUNT(*) FROM outbound_mail_v1 WHERE day=?2 AND system=?6 AND recipient=?4) < 15
    AND (?6=1 OR (SELECT COUNT(*) FROM outbound_mail_v1 WHERE hour=?3 AND sender=?5) < 20)
  ON CONFLICT(nonce) DO NOTHING`;

/** Same limits as the Home, with separate capacity for server messages.
 * Only keyed, short-lived tags go into the estate's operational counters. */
export async function reserveMail(db: D1Database | undefined, secret: string,
  input: { nonce: string; to: string; sender: string | null }, now = Date.now()): Promise<200 | 429 | 503> {
  if (!db || !secret || !input.nonce || input.nonce.length > 256) return 503;
  const day = Math.floor(now / 86400000), hour = Math.floor(now / 3600000);
  try {
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const tag = async (label: string, data: string) => {
      const signed = await crypto.subtle.sign('HMAC', key, bytes.encode('mail-counter/v1/' + label + '/' + data));
      return Array.from(new Uint8Array(signed), b => b.toString(16).padStart(2, '0')).join('');
    };
    const [nonce, recipient, sender] = await Promise.all([
      tag('nonce', input.nonce), tag('recipient/' + day, input.to.trim().toLowerCase()),
      tag('sender/' + hour, input.sender?.toLowerCase() ?? 'system'),
    ]);
    await db.prepare(`CREATE TABLE IF NOT EXISTS outbound_mail_v1 (
      nonce TEXT PRIMARY KEY, day INTEGER NOT NULL, hour INTEGER NOT NULL,
      recipient TEXT NOT NULL, sender TEXT NOT NULL, system INTEGER NOT NULL)`).run();
    const results = await db.batch([
      db.prepare('DELETE FROM outbound_mail_v1 WHERE day < ?').bind(day - 1),
      db.prepare(reserve).bind(nonce, day, hour, recipient, sender, input.sender === null ? 1 : 0),
    ]);
    if (!results[1]?.success) return 503;
    return results[1].meta.changes === 1 ? 200 : 429;
  } catch { return 503; }
}
