// Review F1 — the operator re-anchor ROUTE (/admin/audit-chain/reanchor): only the operator credential reaches the chain
// object; a reason is required; with both, the chain continues and its first event records the repair.
// Real: the Worker app (`index.ts`), its CSRF middleware, `AuditChainDO`, the writer over SQLite in D1's shape.
import { describe, it, expect, afterEach } from 'vitest';
import app from '../src/index.js';
import { AuditChainDO, chainedAuditSinkFor } from '../src/audit-chain.js';
import { sqliteD1, memoryDoState } from './helpers/audit-store.js';

const ORIGIN = 'https://app.example.test';
const MARKER = 'm'.repeat(40);
afterEach(() => { delete process.env.CSRF_SECRET; });

function estate() {
  const d = sqliteD1(); const state = memoryDoState();
  let obj = new AuditChainDO(state, { OPS: d.db, ESTATE_ID: 'test', A2A_INTERNAL_MARKER: MARKER } as never);
  const ns = { idFromName: (n: string) => n, get: () => ({ fetch: (u: string, i: RequestInit) => obj.fetch(new Request(u, i)) }) };
  const env = { CHAIN_ID: '84532', RPC_URL: 'https://rpc.example.test', ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), OPS: d.db, AUDIT_CHAIN: ns, A2A_INTERNAL_MARKER: MARKER, ESTATE_ID: 'test', AP_OPERATOR_TOKEN: 'op-secret' };
  return { d, env: env as unknown as Parameters<typeof app.fetch>[1], restart: () => { obj = new AuditChainDO(state, { OPS: d.db, ESTATE_ID: 'test', A2A_INTERNAL_MARKER: MARKER } as never); } };
}
async function post(e: Parameters<typeof app.fetch>[1], body: unknown, headers: Record<string, string> = {}) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request('https://a2a.example.test/admin/audit-chain/reanchor', { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), e);
}

describe('/admin/audit-chain/reanchor is an operator route', () => {
  it('with the operator credential and a reason, the broken chain continues and records its repair', async () => {
    const { d, env, restart } = estate();
    const sink = chainedAuditSinkFor(env as never)!;
    for (let i = 0; i < 3; i++) await sink.write({ id: `e${i}`, timestamp: new Date().toISOString(), action: 'x', outcome: 'success' });
    d.sqlite.prepare('DELETE FROM audit_events WHERE chain_seq = 2').run(); restart();
    await expect(sink.write({ id: 'x', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).rejects.toThrow(/chain-anchor/);
    const res = await post(env, { reason: 'D1 Time Travel restore drill', operator: 'barb' }, { authorization: 'Bearer op-secret' });
    expect(res.status).toBe(200);
    const last = d.sqlite.prepare('SELECT action, actor_id FROM audit_events ORDER BY chain_seq DESC LIMIT 1').get() as { action: string; actor_id: string };
    expect(last).toEqual({ action: 'harness.audit.reanchor', actor_id: 'operator:barb' });
    await expect(sink.write({ id: 'y', timestamp: new Date().toISOString(), action: 'x', outcome: 'success' })).resolves.toBeDefined();
  });
  it('NEGATIVE TWINS: no credential / a wrong one ⇒ 401; no reason ⇒ 400; no token configured ⇒ the route does not exist', async () => {
    const { env } = estate();
    expect((await post(env, { reason: 'a good long reason' })).status).toBe(401);
    expect((await post(env, { reason: 'a good long reason' }, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post(env, { reason: 'x' }, { authorization: 'Bearer op-secret' })).status).toBe(400);
    const { AP_OPERATOR_TOKEN: _t, ...rest } = env as unknown as Record<string, unknown>;
    expect((await post(rest as never, { reason: 'a good long reason' }, { authorization: 'Bearer op-secret' })).status).toBe(404);
  });
});
