import { describe, expect, it } from 'vitest';
import { relayIssuerOperator } from '../src/estate-issuer-operator.js';

const token = 'o'.repeat(43);
const ask = (act: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, host?: (r: Request) => Promise<Response>) => {
  const seen: Request[] = [];
  const env = host === undefined ? {} : { ESTATE_MEMBERSHIP_ISSUER: { fetch: async (r: Request) => { seen.push(r); return host(r); } } };
  return relayIssuerOperator(env, new Request('https://runtime.example/ops/estate-issuer/' + act, { method: init.method ?? 'POST',
    headers: { authorization: 'Bearer ' + token, ...init.headers }, ...(init.body !== undefined ? { body: init.body } : {}) }), act).then((reply) => ({ reply, seen }));
};
const ok = async () => Response.json({ issuer: { enrolled: true, founded: false, sequence: 1 } });

describe('the operator’s relay to the issuer host', () => {
  it('forwards the operator’s own token to the two operator calls and passes the answer on', async () => {
    const { reply, seen } = await ask('status', {}, ok);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ issuer: { enrolled: true, founded: false, sequence: 1 } });
    expect(reply.headers.get('cache-control')).toBe('private, no-store');
    expect(seen[0]!.url).toBe('https://estate-membership-issuer.internal/v1/estate-issuer/status');
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer ' + token);
    expect((await ask('enrol', { body: '{}' }, async () => Response.json({ state: 'pending' }))).seen[0]!.url).toMatch(/\/v1\/estate-issuer\/enrol$/);
  });

  it('relays nothing else: another act, a browser, a body, a bad token shape', async () => {
    for (const [act, init] of [['change', {}], ['open', {}], ['status', { method: 'PUT' }], ['status', { headers: { cookie: 'a=b' } }], ['status', { headers: { origin: 'https://x.example' } }],
      ['status', { headers: { authorization: 'Bearer short' } }], ['enrol', { body: '{"command":{}}' }]] as const) {
      const { reply, seen } = await ask(act, init as never, ok);
      expect(reply.status, act).toBe(403);
      expect(seen).toEqual([]);
    }
  });

  it('says when the host is not bound, and hides why the host refused', async () => {
    expect((await ask('status')).reply.status).toBe(503);
    const refused = await ask('status', {}, async () => Response.json({ error: 'membership_issue_refused', why: 'x' }, { status: 403 }));
    expect(refused.reply.status).toBe(403);
    expect(await refused.reply.json()).toEqual({ error: 'membership_issue_refused' });
    expect((await ask('status', {}, async () => { throw Error('down'); })).reply.status).toBe(503);
  });
});
