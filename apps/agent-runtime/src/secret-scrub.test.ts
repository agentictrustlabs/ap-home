import { describe, expect, it } from 'vitest';
import { gatewaySecrets, scrubResponse, scrubText } from './secret-scrub';

const KEY = 'AbCdEf0123456789xyzKEY';
const env = {
  RPC_URL: `https://home-rpc.gcid.io/?k=${KEY}`,
  RPC_URL_BROWSER: 'https://home-rpc.gcid.io/?k=PUBLICbrowserTOKEN123',
  OTHER: 'nothing',
};

describe('secret-scrub', () => {
  it('collects the server key and URL, never the browser one', () => {
    const s = gatewaySecrets(env);
    expect(s).toContain(KEY);
    expect(s).toContain(env.RPC_URL);
    expect(s.some((x) => x.includes('PUBLICbrowser'))).toBe(false);
    expect(s[0]).toBe(env.RPC_URL); // longest first
  });
  it('scrubs a viem-style 429 message', () => {
    const msg = `HTTP request failed.\n\nStatus: 429\nURL: ${env.RPC_URL}\nRequest body: {"method":"eth_call"}`;
    const out = scrubText(msg, gatewaySecrets(env));
    expect(out).not.toContain(KEY);
    expect(out).toContain('URL: [redacted]');
  });
  it('scrubs a JSON error response and keeps status and headers', async () => {
    const res = new Response(JSON.stringify({ ok: false, detail: `fetch ${env.RPC_URL} failed; k=${KEY}` }), {
      status: 500, headers: { 'content-type': 'application/json', 'x-a': '1' },
    });
    const clean = await scrubResponse(res, gatewaySecrets(env));
    expect(clean.status).toBe(500);
    expect(clean.headers.get('x-a')).toBe('1');
    const body = await clean.text();
    expect(body).not.toContain(KEY);
    expect(JSON.parse(body).detail).toBe('fetch [redacted] failed; k=[redacted]');
  });
  it('leaves streams and responses without a secret untouched', async () => {
    const sse = new Response('data: ' + KEY, { headers: { 'content-type': 'text/event-stream' } });
    expect(await scrubResponse(sse, gatewaySecrets(env))).toBe(sse);
    const none = new Response('{}', { headers: { 'content-type': 'application/json' } });
    expect(await (await scrubResponse(none, [])).text()).toBe('{}');
  });
});
