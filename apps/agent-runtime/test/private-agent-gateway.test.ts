import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { privateAgentGateway } from '../src/private-agent-gateway.js';
import { privateAgentGatewayBinding } from '../../home/app/_lib/private-agent-gateway.js';

const token = 't'.repeat(43), digest = createHash('sha256').update(token).digest('hex'), origin = 'https://gate.example';
const agent = ('0x' + '1'.repeat(40)) as `0x${string}`;
const gate = () => ({
  workspace: vi.fn(async () => null), open: vi.fn(async () => null), state: vi.fn(async () => 'reserved' as const),
  act: vi.fn(async () => ({ action: 'logout' as const })), archive: vi.fn(async () => null),
});
const post = (path: string, body: unknown, bearer = token, method = 'POST') => new Request(origin + path, {
  method, headers: { authorization: 'Bearer ' + bearer }, ...(method === 'POST' && { body: typeof body === 'string' ? body : JSON.stringify(body) }) });

it('passes scoped requests through for the Home, and a refusal arrives as a refusal', async () => {
  const g = gate(), serve = privateAgentGateway(g, digest);
  const send = vi.fn((url: string | URL | Request, init?: RequestInit) => serve(new Request(url as string, init)));
  const home = privateAgentGatewayBinding(origin, token, send as unknown as typeof fetch)!;
  const q = { iss: 'https://home.example', chainId: 1, agent };
  const sessionToken = ('0x' + '1'.repeat(64)) as `0x${string}`;
  const request = { iss: q.iss, chainId: q.chainId, command: { op: 'status' as const, sessionToken } };
  expect(await home.workspace!(request)).toBeNull();
  expect(g.workspace).toHaveBeenCalledWith(request);
  expect(await home.state(q)).toBe('reserved');
  expect(g.state).toHaveBeenCalledWith(q);
  expect(await home.open({ ...q, aud: 'demo-sso', proof: { kind: 'email', hash: 'a', rotation: 0, nonce: 'n' } })).toBeNull();
  expect(await home.act({ ...q, session: agent, command: { action: 'logout' } })).toEqual({ action: 'logout' });
  expect(await home.archive!({ ...q, command: { action: 'list', kind: 'note' } })).toBeNull();
});

it('refuses another caller, another path and a malformed question before asking the gate', async () => {
  const g = gate(), serve = privateAgentGateway(g, digest);
  for (const [request, status] of [
    [post('/v1/private-agent/workspace', {}, 'x'.repeat(43)), 401],
    [post('/v1/private-agent/state', {}, 'x'.repeat(43)), 401], [post('/v1/private-agent/reset', {}), 404],
    [post('/v1/private-agent/state?x=1', {}), 404], [post('/v1/private-agent/state', {}, token, 'GET'), 404],
    [post('/v1/private-agent/state', '{'), 400], [post('/v1/private-agent/state', []), 400],
    [post('/v1/private-agent/act', 'x'.repeat(97 * 1024)), 413],
  ] as const) expect((await serve(request)).status).toBe(status);
  for (const f of Object.values(g)) expect(f).not.toHaveBeenCalled();
  expect(() => privateAgentGateway(g, 'short')).toThrow();
});

it('an outage is an error for the Home, never an answer', async () => {
  const g = gate(); g.state.mockRejectedValue(Error('down'));
  const serve = privateAgentGateway(g, digest);
  expect((await serve(post('/v1/private-agent/state', {}))).status).toBe(502);
  for (const reply of [new Response('{}'), new Response('{"answer":"reserved"}', { status: 502 }), new Response('<html>')]) {
    const home = privateAgentGatewayBinding(origin, token, (async () => reply) as unknown as typeof fetch)!;
    await expect(home.state({ iss: origin, chainId: 1, agent })).rejects.toThrow();
  }
  expect(privateAgentGatewayBinding(undefined, undefined)).toBeUndefined();
  for (const [u, t] of [[origin, undefined], [undefined, token], ['http://gate.example', token], [origin + '/x', token], [origin, 'short']])
    expect(() => privateAgentGatewayBinding(u, t)).toThrow();
});
