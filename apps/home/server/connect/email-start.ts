// POST /connect/email/start — send a one-time 6-digit code to an email (email-auth, login-grade).
//   body: { email, aud? }
// The OTP record is keyed by SHA-256(email) (NOT the code — so a code can't be brute-forced blindly;
// verification requires knowing the email, and per-email attempts are bounded in email-verify). The raw
// email is never stored. Deploy-safe: with no SendGrid key the sender logs (no send), still returns ok.
import { setupBinding } from '../_lib/full-home';
import { privateChoice, privateFailure, privateNonce, privateScope } from '../_lib/private-sign-in';
import type { FnContext } from '../_lib/server-broker';
import { sendEmail, otpEmail, emailSendingEnabled } from '../_lib/email-sender';
import { emailHash } from '../../src/lib/kv-indexer';
import { whitelabel } from '../../src/whitelabel/config';
import { clearOtpTries } from '../_lib/otp-attempts';
import { callerIp, checkThenCount, emailLimitResponse, emailSendLimits } from '../_lib/signin-limits';
import { mailboxPins, pendingChallengeKey } from '../_lib/mailbox-challenge';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...cors } });

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** 6-digit cryptographically-random code. */
function newOtp(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000;
  return n.toString().padStart(6, '0');
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as { email?: string; aud?: string } | null;
  const email = (body?.email ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ error: 'a valid email is required' }, 400);

  const reserved = privateChoice(request);
  const home = privateScope({ request, env }, !reserved);
  const scope = body?.aud && body.aud !== home?.aud ? null : home;
  if ((reserved || scope) && (!scope || (body?.aud !== undefined && body.aud !== scope.aud) ||
      !env.AUTH_CODES.compareAndSet || (!env.MAILBOX_CHALLENGE && (!env.AUTH_CODES.incr || !emailSendingEnabled(env)))))
    return privateFailure();
  const nonce = scope ? privateNonce() : '';
  let setup: string | undefined;
  try { if (scope) setup = await setupBinding({ request, env }, 'email', nonce, scope); }
  catch { return privateFailure(); }
  const intent = { aud: body?.aud ?? env.DEMO_SSO_AUD ?? 'demo-sso',
    ...(scope && { [reserved ? 'reserved' : 'automatic']: { ...scope, nonce, setup } }) };
  const hash = await emailHash(email);
  const key = `emailotp:${hash}`;
  // Every code email counts (signin-limits.ts): the caller's IP, the address, and the whole Home. Nothing is counted
  // unless all pass, and past any of them nothing is stored or sent. The address is counted by its hash.
  const over = await checkThenCount(env.AUTH_CODES, emailSendLimits(env as unknown as Record<string, unknown>), [
    ['sendPerIpHour', callerIp(request)], ['sendPerAddressHour', hash], ['sendPerAddressDay', hash], ['sendTotalDay', 'all'],
  ]);
  if (over) {
    console.warn(`[signin] code email refused: ${over.name} (${over.count}/${over.max})`);
    return emailLimitResponse(over, cors);
  }
  // Spec 465 §6.3 rule 2: with the challenge service bound, the code is made, mailed and kept THERE. This server
  // relays the address and remembers only which audience asked. A switch, not a fallback: a failure refuses.
  if (env.MAILBOX_CHALLENGE) {
    const pins = mailboxPins(env);
    if (!pins) {
      console.error('[signin] mailbox challenge is bound but its receipt pins are not set');
      return json({ error: 'sign-in by email is not available right now' }, 503);
    }
    const pending = pendingChallengeKey(hash);
    await env.AUTH_CODES.put(pending, JSON.stringify(intent), { expirationTtl: 300 });
    const started = await env.MAILBOX_CHALLENGE.start({ address: email, audience: pins.audience })
      .catch(() => ({ ok: false as const, reason: 'unreachable' as const }));
    if (!started.ok) {
      await env.AUTH_CODES.delete(pending);
      console.warn(`[signin] mailbox challenge did not start: ${started.reason}`);
      return json({ error: 'could not send the code' }, 502);
    }
    return json({ ok: true, delivery: 'sent' });
  }
  const code = newOtp();
  // A new code starts a fresh per-code try count (audit H-05). It does NOT buy fresh guesses for the address: wrong
  // codes are also counted per address across every code it was sent (email-verify, failPerAddress*).
  await clearOtpTries(env.AUTH_CODES, key);
  await env.AUTH_CODES.put(
    key,
    JSON.stringify({ code, ...intent, attempts: 0 }),
    { expirationTtl: 600 }, // 10 minutes
  );

  const sent = await sendEmail(env, { ...otpEmail(email, code, whitelabel.brand.name), signinCode: true });
  if (!sent.ok && scope) {
    await env.AUTH_CODES.compareAndSet!(key, JSON.stringify({ code, ...intent, attempts: 0 }), null);
    return privateFailure();
  }
  if (!sent.ok) return json({ error: `could not send the code: ${sent.error}` }, 502);
  // `delivery:'logged'` tells the client (dev) the code was console-logged, not emailed (no provider key).
  // Testing convenience: echo the code when UNCONFIGURED + DEV_OTP_ECHO=true (a real SendGrid key never echoes).
  const echo = !emailSendingEnabled(env) && env.DEV_OTP_ECHO === 'true';
  return json({ ok: true, delivery: emailSendingEnabled(env) ? 'sent' : 'logged', ...(echo ? { devCode: code } : {}) });
};
