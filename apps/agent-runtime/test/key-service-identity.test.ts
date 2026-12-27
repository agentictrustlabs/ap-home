import { expect, it } from 'vitest';
import { identityOnce } from '../src/key-service-identity.js';

const base = 'https://kms.example';
const headers = (token = 't1') => ({ authorization: `Bearer ${token}`, 'x-akcs-tenant-id': 'estate', 'x-akcs-request-id': crypto.randomUUID() });

it('asks once whose key it is, per caller and per question, and never for a signature (spec 466 L37)', async () => {
  let at = 1_000, status = 200; const asked: string[] = [];
  const f = identityOnce((async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method} ${new URL(url).pathname}`);
    return Response.json({ ethereumAddress: '0xabc', n: asked.length }, { status });
  }) as typeof fetch, () => at);
  const key = (id: string, token?: string) => f(`${base}/v1/keys/${id}/public-key`, { method: 'GET', headers: headers(token), body: null });
  const resolve = (sub: string) => f(`${base}/v1/derived-signers/resolve`, { method: 'POST', headers: headers(), body: new TextEncoder().encode(JSON.stringify({ sub })) });
  // A refusal is passed on and never kept.
  status = 429; expect((await key('a')).status).toBe(429); status = 200;
  expect(await (await key('a')).json()).toEqual(await (await key('a')).json());
  expect(asked).toHaveLength(2);
  await key('b'); await key('a', 't2'); await resolve('one'); await resolve('one'); await resolve('two');
  expect(asked).toHaveLength(6);
  const sign = () => f(`${base}/v1/keys/a/sign`, { method: 'POST', headers: headers(), body: new TextEncoder().encode('{}') });
  await sign(); await sign();
  expect(asked.filter((a) => a.endsWith('/sign'))).toHaveLength(2);
  at += 10 * 60_000;
  await key('a');
  expect(asked).toHaveLength(9);
});
