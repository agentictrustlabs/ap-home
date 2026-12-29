// Ring 0 spec 469 §4 — which requests the Home gives to a person's own web address, and that no other request changes.
// What those three answer, end to end, is in apps/agent-runtime/test/agent-web-identity.test.ts.
import { describe, expect, it } from 'vitest';
import { agentWebRewrites } from '../src/lib/agent-web-rewrites.mjs';
import { onAgentWebA2a, onAgentWebDocument } from './agent-web';

const ZONE = 'hope.example.org', URL_ = `https://ana.${ZONE}/.well-known/did.json`;
const env = { AGENT_WEB_ZONE: ZONE, A2A_CUSTODY_URL: 'https://runtime.example/', DEMO_EDGE_URL: 'https://edge.example' };

describe('the rewrites', () => {
  it('exist only in a build that names a zone', () => {
    expect(agentWebRewrites(undefined)).toEqual([]);
    expect(agentWebRewrites('')).toEqual([]);
  });
  it('take exactly three paths, on one-label hosts of that zone', () => {
    const rules = agentWebRewrites(ZONE);
    expect(rules.map((r) => [r.source, r.destination])).toEqual([['/.well-known/did.json', '/agent-web/did.json'], ['/.well-known/agent-card.json', '/agent-web/agent-card.json'], ['/api/a2a', '/agent-web/a2a']]);
    const host = new RegExp(`^${rules[0]!.has[0]!.value}$`); // how Next reads a host condition
    expect([`ana.${ZONE}`, `ana-b.${ZONE}`].every((h) => host.test(h))).toBe(true);
    expect([ZONE, `www.${ZONE}`, `a.b.${ZONE}`, `ana.hopeXexample.org`, `ana.${ZONE}.evil.test`, 'ana.other.org'].some((h) => host.test(h))).toBe(false);
  });
});

describe('the handler', () => {
  it('says unavailable, never “not found”, when the runtime is not configured, fails, or redirects', async () => {
    const never = async () => { throw Error('must not be asked'); };
    expect((await onAgentWebDocument(new Request(URL_), 'did.json', { ...env, A2A_CUSTODY_URL: undefined }, never)).status).toBe(503);
    for (const status of [500, 503, 302]) expect((await onAgentWebDocument(new Request(URL_), 'did.json', env, async () => new Response(null, { status }))).status).toBe(503);
    expect((await onAgentWebDocument(new Request(URL_), 'did.json', env, never)).status).toBe(503);
  });
  it('never answers as a person at the Home’s own `www` host', async () => {
    const any = async () => Response.json({ name: 'www.me' });
    expect((await onAgentWebDocument(new Request(`https://www.${ZONE}/.well-known/did.json`), 'did.json', env, any)).status).toBe(404);
    expect((await onAgentWebA2a(new Request(`https://www.${ZONE}/api/a2a`, { method: 'POST', body: '{}' }), env, any)).status).toBe(404);
  });
  it('has no other document, and needs its own estate’s edge', async () => {
    const asked: string[] = [], runtime = async (u: string) => { asked.push(u); return Response.json({ name: 'ana.me' }); };
    expect((await onAgentWebDocument(new Request(URL_), 'route', env, runtime)).status).toBe(404);
    expect(asked).toEqual([]);
    const post = () => new Request(`https://ana.${ZONE}/api/a2a`, { method: 'POST', body: '{}' });
    expect((await onAgentWebA2a(post(), { ...env, DEMO_EDGE_URL: undefined }, runtime)).status).toBe(503);
    expect(asked).toEqual([`https://runtime.example/agent-web/ana.${ZONE}/route`]);
    expect((await onAgentWebA2a(post(), env, async (u) => u.startsWith('https://edge') ? new Response(null, { status: 307 }) : runtime(u))).status).toBe(502);
  });
});
