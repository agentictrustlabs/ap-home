import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mailboxGateway } from '../src/evidence/mailbox-gateway.js';
import { mailboxGatewayBinding } from '../../home/app/_lib/mailbox-gateway';

const token = 'home-token-0123456789-0123456789-abcdef', tokenSha256 = createHash('sha256').update(token).digest('hex');
const target = () => ({ start: vi.fn(async () => ({ ok: true, expiresAt: 5 }) as const), check: vi.fn(async () => ({ ok: false, reason: 'wrong_code' }) as const), bind: vi.fn(async () => ({ ok: true, receipt: 'r' }) as const) });
const post = (path: string, body: unknown, bearer: string | null = token) => new Request('https://gate.example' + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: bearer ? { authorization: 'Bearer ' + bearer } : {} });
const start = { address: 'a@example.com', audience: 'aud' };

describe('the mailbox gateway', () => {
  it('carries the three questions to the service, end to end with the Home\'s client', async () => {
    const t = target(), gate = mailboxGateway({ target: t, tokenSha256 });
    const home = mailboxGatewayBinding('https://gate.example', token, ((u: string, i: RequestInit) => gate(new Request(u, i))) as typeof fetch)!;
    expect(await home.start(start)).toEqual({ ok: true, expiresAt: 5 });
    expect(await home.check({ ...start, code: '123456', agent: null })).toEqual({ ok: false, reason: 'wrong_code' });
    expect(await home.bind({ ...start, confirmation: 'c', agent: '0x1' })).toEqual({ ok: true, receipt: 'r' });
    expect(t.start).toHaveBeenCalledWith(start);
    expect(t.check).toHaveBeenCalledWith({ ...start, code: '123456', agent: null });
  });
  it('refuses a missing or wrong token before it reads anything', async () => {
    const t = target(), gate = mailboxGateway({ target: t, tokenSha256 });
    for (const bearer of [null, 'x'.repeat(40)]) expect((await gate(post('/v1/mailbox/start', start, bearer))).status).toBe(401);
    expect(t.start).not.toHaveBeenCalled();
  });
  it('does not offer the receipt question, another path, another method or a query', async () => {
    const gate = mailboxGateway({ target: target(), tokenSha256 });
    for (const r of [post('/v1/mailbox/useReceipt', start), post('/', start), post('/v1/mailbox/start?x=1', start), new Request('https://gate.example/v1/mailbox/start')]) expect((await gate(r)).status).toBe(404);
  });
  it('refuses a missing, extra or wrongly typed field and an oversized body', async () => {
    const t = target(), gate = mailboxGateway({ target: t, tokenSha256 });
    for (const b of [{ address: 'a' }, { ...start, scope: 'x' }, { ...start, audience: 1 }, [], 'nope']) expect((await gate(post('/v1/mailbox/start', b))).status).toBe(400);
    expect((await gate(post('/v1/mailbox/bind', { ...start, confirmation: 'c', agent: null }))).status).toBe(400);
    expect((await gate(post('/v1/mailbox/start', { ...start, address: 'a'.repeat(5000) }))).status).toBe(413);
    expect(t.start).not.toHaveBeenCalled();
  });
  it('fails the Home\'s call when the service fails, and refuses half a configuration', async () => {
    const t = target(); t.start.mockRejectedValue(new Error('down'));
    const gate = mailboxGateway({ target: t, tokenSha256 });
    const home = mailboxGatewayBinding('https://gate.example', token, ((u: string, i: RequestInit) => gate(new Request(u, i))) as typeof fetch)!;
    await expect(home.start(start)).rejects.toThrow('HTTP 502');
    expect(mailboxGatewayBinding(undefined, undefined)).toBeUndefined();
    expect(() => mailboxGatewayBinding('https://gate.example', undefined)).toThrow('together');
    expect(() => mailboxGatewayBinding('http://gate.example', token)).toThrow('together');
  });
});
