import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { HomeMcpStoreDO, Store, ConsentWithdrawn, sealWire, kekFrom, sha256b64, type CodeRow, type TokenRow } from '../src/store.js';

import app from '../src/index.js';

function database() {
  const db = new DatabaseSync(':memory:');
  const state = { storage: { sql: { exec(sql: string, ...args: string[]) { return db.prepare(sql).all(...args); } },
    transactionSync<T>(run: () => T) {
      db.exec('BEGIN');
      try { const result = run(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    } } };
  const object = new HomeMcpStoreDO(state as never);
  return { open: () => new Store(object as never), db, object };
}

describe('holder withdrawal at the authorization store', () => {
  it('fences in-flight issuance, retains the other connection and accepts a subsequent consent', async () => {
    const { open, db } = database();
    try {
      const store = open();
      const id = 'mcp_fixture';
      await store.putClient({ client_id: id, redirect_uris: [], created_at: Date.now(), token_endpoint_auth_method: 'none' });
      const old = Date.now() - 2000;
      const code = (sub: string, value: string, consentStartedAt: number): CodeRow => ({ code: value, client_id: id, sub, resource: 'https://mcp.example/mcp',
        code_challenge: 'fixture', redirect_uri: 'https://client.example', scope: ['ask'], created_at: Date.now(), consentStartedAt });
      const token = (sub: string, hash: string): TokenRow => ({ token_hash: hash, kind: 'access', client_id: id, sub, scope: ['ask'], resource: 'https://mcp.example/mcp',
        created_at: Math.floor(Date.now()/1000), exp: Date.now()+60000 });
      for (const sub of ['holder','other']) {
        await store.putCode(code(sub, sub, old));
        const exchange = open();
        await exchange.takeCode(sub);
        await exchange.putToken(sub, token(sub, sub));
      }
      const inFlight = open();
      await store.putCode(code('holder', 'pending', old));
      await inFlight.takeCode('pending');
      const notice = crypto.randomUUID();
      const withdrawn = await store.withdraw('holder', id, notice);
      expect(withdrawn.accepted).toBe(true);
      expect(await store.getToken('holder')).toBeNull();
      expect(await store.getToken('other')).toBeTruthy();
      await expect(inFlight.putToken('late', token('holder', 'late'))).rejects.toBeInstanceOf(ConsentWithdrawn);
      await expect(store.putCode(code('holder', 'late-code', old))).rejects.toBeInstanceOf(ConsentWithdrawn);
      await store.putCode(code('holder', 'new', withdrawn.effectiveAt! + 1));
      const fresh = open();
      await fresh.takeCode('new');
      await fresh.putToken('fresh', token('holder', 'fresh'));
      expect(await store.withdraw('holder', id, notice)).toEqual(withdrawn);
      expect(await store.getToken('fresh')).toBeTruthy();
    } finally { db.close(); }
  });
  it('closes an open MCP stream when the holder withdraws during a public card read', async () => {
    const { open, db, object } = database();
    const store = open();
    const sub = 'eip155:34348:0x' + 'a'.repeat(40);
    const client = 'mcp_stream';
    const resource = 'https://mcp.example/mcp';
    const secret = 'local-test-secret';
    const hash = await sha256b64(secret + ':local-access');
    const env = { STORE: { get: () => object, idFromName: () => 'test' }, HOME_MCP_PRIVATE_KEY: '0x' + '1'.repeat(64),
      TOKEN_SECRET: secret, AGENT_HOST_PATTERN: 'https://{label}.example', A2A_ORIGIN: 'https://a2a.example' };
    const { enc, iv } = await sealWire(await kekFrom(secret), {} as never);
    await store.putClient({ client_id: client, redirect_uris: [], created_at: Date.now(), token_endpoint_auth_method: 'none' });
    await store.putPerson({ sub, agent: sub.split(':')[2], client_ids: [client], wire_enc: enc, wire_iv: iv, wire_ref: '', connected_at: Date.now() });
    await store.putCode({ code: 'code', client_id: client, sub, resource, code_challenge: '', redirect_uri: '', scope: ['ask'], created_at: Date.now() });
    await store.takeCode('code');
    await store.putToken(hash, { sub, client_id: client, token_hash: hash, kind: 'access', scope: ['ask'], resource, exp: Date.now()+60000, created_at: Math.floor(Date.now()/1000) });
    const entered = Promise.withResolvers<void>();
    const card = Promise.withResolvers<Response>();
    const network = vi.fn(async () => { entered.resolve(); return card.promise; });
    vi.stubGlobal('fetch', network);
    const work: Promise<unknown>[] = [];
    try {
      const response = await app.request(resource, { method: 'POST', headers: { authorization: 'Bearer local-access', accept: 'text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'public_shelf', arguments: { agent: 'resident.me' } } }) },
        env as never, { waitUntil: (p: Promise<unknown>) => work.push(p) } as never);
      const frames = response.text();
      await entered.promise;
      expect((await store.withdraw(sub, client, crypto.randomUUID())).accepted).toBe(true);
      card.resolve(Response.json({ name: 'resident', url: 'https://resident.example/api/a2a' }));
      expect(await frames).toContain('"code":-32001');
      expect(network).toHaveBeenCalledTimes(1);
      await Promise.all(work);
    } finally { vi.unstubAllGlobals(); db.close(); }
  });
});
