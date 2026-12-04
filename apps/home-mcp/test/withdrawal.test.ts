import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { HomeMcpStoreDO, Store, ConsentWithdrawn, type CodeRow, type TokenRow } from '../src/store.js';

function database() {
  const db = new DatabaseSync(':memory:');
  const state = { storage: { sql: { exec(sql: string, ...args: string[]) { return db.prepare(sql).all(...args); } },
    transactionSync<T>(run: () => T) {
      db.exec('BEGIN');
      try { const result = run(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    } } };
  const object = new HomeMcpStoreDO(state as never);
  return { open: () => new Store(object as never), db };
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
});
