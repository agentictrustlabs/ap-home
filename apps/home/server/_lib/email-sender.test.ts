import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { sendEmail } from './email-sender';

afterEach(() => { vi.unstubAllGlobals(); });

it('allows sign-in mail on Cloudflare while rejecting redirects of the signed request', async () => {
  // Node supports this fetch mode even when a Worker would throw before sending.
  // Check the template used by the estate builder as well as the request itself.
  const config = JSON.parse(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'));
  expect(config.compatibility_flags).toContain('fetch_redirect_error');
  expect(config.compatibility_flags).not.toContain('no_fetch_redirect_error');

  const transport = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal('fetch', transport);
  const env = { A2A_CUSTODY_URL: 'https://runtime.invalid', A2A_CUSTODY_BRIDGE_SECRET: 'test-only' };
  const message = { to: 'smoke@home.invalid', subject: 'Test', html: 'Test', text: 'Test', signinCode: true };
  expect(await sendEmail(env, message)).toEqual({ ok: true });
  const [url, init] = transport.mock.calls[0]!;
  expect(url).toBe('https://runtime.invalid/email/send');
  expect(init.method).toBe('POST');
  expect(init.redirect).toBe('error');
  expect(new Headers(init.headers).get('X-Bridge-Audience')).toBe('email.send');

  transport.mockRejectedValueOnce(new TypeError('redirect rejected'));
  expect(await sendEmail(env, message)).toMatchObject({ ok: false, failure: 'unconfirmed' });
  expect(transport).toHaveBeenCalledTimes(2);
});
