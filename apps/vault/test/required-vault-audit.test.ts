// Every vault open needs durable evidence even when the browser and DEK are warm.
import { describe, expect, it, vi } from 'vitest';
import { buildEvent } from '@agenticprimitives/audit';
import { buildAuditSink } from '../src/index.js';
import type { DekWrapper } from '@agenticprimitives/vault';
import { auditedDekWrapper, requireVaultDecision, VaultAuditUnavailable } from '../src/required-vault-audit.js';
import { d1Available, migratedD1 } from './support/d1.js';

const request = () => ({
  aadContext: { owner: crypto.randomUUID(), resource: 'member.profile:' + crypto.randomUUID(), classification: 'internal' },
  encryptedDataKey: crypto.getRandomValues(new Uint8Array(32)), keyId: crypto.randomUUID(), keyVersion: '1',
});

describe.skipIf(!d1Available)('required audit for vault objects', () => {
  it.each(['vault.oauth.mint', 'vault.read.authorized'])(
    'keeps %s mandatory through the shared Worker sink', async action => {
      const { db, sqlite } = migratedD1();
      try {
        const sink = buildAuditSink({ DB: db } as never);
        sqlite.exec("CREATE TRIGGER refuse BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'unavailable'); END");
        await expect(sink.write(buildEvent({ action, outcome: 'success' }))).rejects.toThrow();
      } finally { sqlite.close(); }
    },
  );

  it('requires an insert before every access, even with a previously decrypted data key', async () => {
    const { db, sqlite } = migratedD1();
    const history = () => sqlite.prepare("SELECT * FROM audit_events WHERE action='vault.read.authorized'").all();
    const unwrap = vi.fn(async () => {
      expect(history()).toHaveLength(1); // the insert preceded the first unwrap
      return crypto.getRandomValues(new Uint8Array(32));
    });
    const wrapper = auditedDekWrapper(db, { decryptSessionDataKey: unwrap } as unknown as DekWrapper);
    const requestOne = request();
    try {
      const dataKey = await wrapper.decryptSessionDataKey(requestOne);
      expect(unwrap).toHaveBeenCalledOnce();
      expect(history()[0]?.digest).toMatch(/^0x[0-9a-f]{64}$/);
      const stored = JSON.stringify(history());
      for (const value of [requestOne.keyId, requestOne.aadContext.owner, requestOne.aadContext.resource]) {
        expect(stored.includes(value)).toBe(false);
      }
      sqlite.exec("CREATE TRIGGER refuse BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'private error'); END");
      for (const input of [requestOne, request()]) {
        await expect(wrapper.decryptSessionDataKey(input)).rejects.toThrow(VaultAuditUnavailable);
      }
      expect(history()).toHaveLength(1);
      sqlite.exec('DROP TRIGGER refuse');
      expect(await wrapper.decryptSessionDataKey(requestOne)).toEqual(dataKey);
      expect(history()).toHaveLength(2);
      expect(unwrap).toHaveBeenCalledOnce();
    } finally { sqlite.close(); }
  });

  it('binds an authorization digest to the precise object and key version', async () => {
    const { db, sqlite } = migratedD1();
    const wrapper = auditedDekWrapper(db, {
      decryptSessionDataKey: async () => crypto.getRandomValues(new Uint8Array(32)),
    } as unknown as DekWrapper);
    const item = request();
    try {
      for (const input of [item, { ...item, keyVersion: '2' }, { ...item, aadContext: request().aadContext }]) {
        await wrapper.decryptSessionDataKey(input);
      }
      expect(sqlite.prepare('SELECT DISTINCT digest FROM audit_events').all()).toHaveLength(3);
    } finally { sqlite.close(); }
  });

  it('records only a digest of the issued OAuth envelope', async () => {
    const { db, sqlite } = migratedD1();
    const token = crypto.randomUUID();
    try {
      await requireVaultDecision(db, 'vault.oauth.mint', [token]);
      const row = sqlite.prepare('SELECT * FROM audit_events').get();
      expect(row?.action).toBe('vault.oauth.mint');
      expect(row?.digest).toMatch(/^0x[0-9a-f]{64}$/);
      expect(JSON.stringify(row).includes(token)).toBe(false);
    } finally { sqlite.close(); }
  });
});
