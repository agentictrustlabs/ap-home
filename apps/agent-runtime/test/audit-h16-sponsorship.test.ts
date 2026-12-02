// Negative twin for audit 2026-12-02 H-16 (P2-2), the operator half: /admin/topup-paymaster moves the top-up account's
// ETH and answered any caller holding a CSRF pair (which /auth/csrf gives any client naming an allowed origin).
import { describe, it, expect, afterEach } from 'vitest';
import app from '../src/index.js';

const ORIGIN = 'https://app.example.test';
const SECRET = 'ab'.repeat(32);
afterEach(() => { delete process.env.CSRF_SECRET; });
const env = (over: Record<string, unknown> = {}) => ({ CHAIN_ID: '84532', RPC_URL: 'https://rpc.example.test', ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: SECRET, ...over }) as unknown as Parameters<typeof app.fetch>[1];

async function csrfPost(path: string, e: Parameters<typeof app.fetch>[1], headers: Record<string, string> = {}) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json', ...headers }, body: '{}' }), e);
}

describe('/admin/topup-paymaster is an operator route (audit H-16)', () => {
  it('a caller with only a CSRF pair is refused; unconfigured, the route does not exist', async () => {
    const configured = env({ AP_OPERATOR_TOKEN: 'op-secret', PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '2'.repeat(40) });
    expect((await csrfPost('/admin/topup-paymaster', configured)).status).toBe(401);
    expect((await csrfPost('/admin/topup-paymaster', configured, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await csrfPost('/admin/topup-paymaster', env({ PAYMASTER: '0x' + '1'.repeat(40), ENTRY_POINT: '0x' + '2'.repeat(40) }))).status).toBe(404);
  });
});
