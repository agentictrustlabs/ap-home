import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { akcsVaultKeyRef, selectVaultKeyProvider } from '@agenticprimitives/key-custody';
import { withLocalRestore } from '../scripts/akcs-local-restore.js';
import { createDemoVault } from '../src/vault.js';
import { versionedAkcsWrapper } from '../src/akcs-vault-versions.js';
import { auditedDekWrapper } from '../src/required-vault-audit.js';
import { migratedD1 } from './support/d1.js';

const binary = process.env.AKCS_DRILL_BINARY;
it.skipIf(!binary)('reopens two versions through restarted AKCS and a fresh PostgreSQL restore', async () => {
  const { backup } = await import('node:sqlite');
  const report = await withLocalRestore(binary!, async ({ dir, owner, service, verifyAudit, rotate, restore }) => {
    const source = migratedD1(), target = migratedD1();
    const records = ['vault:member.profile', 'vault:library.file'].map(resource => ({
      owner, resource, data: { value: randomUUID() },
    }));
    const unwrapped: number[] = [];
    const vault = (db: D1Database, role: 'vault' | 'rotator' = 'vault') => {
      const provider = selectVaultKeyProvider({
        kmsKeyRef: akcsVaultKeyRef(owner),
        agenticKms: {
          ...service(role), maxRetries: 0, acceptedProtectionLevels: ['DEV_LOCAL'],
          fetch: async (url, init) => {
            const res = await fetch(url, init);
            if (res.ok && String(url).endsWith('/unwrap')) {
              unwrapped.push(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)).keyVersion);
            }
            return res;
          },
        },
      });
      return createDemoVault(db, versionedAkcsWrapper(owner, auditedDekWrapper(db, provider)));
    };
    try {
      const original = vault(source.db);
      const rows = (db: typeof source) => db.sqlite.prepare('SELECT * FROM vault_objects ORDER BY created_at, resource').all();
      const meta = (db: typeof source) => rows(db).map(row => JSON.parse(String(row.crypto_meta)));
      await original.write(records[0]!);
      const key = meta(source)[0].dekKid;
      await rotate(key);
      await original.write(records[1]!);
      expect(meta(source).every(item => item.dekKid === key)).toBe(true);
      expect(meta(source).map(item => item.keyVersion).sort()).toEqual(['1', '2']);
      const history = verifyAudit();
      const count = (proof: string) => Number(proof.split(' ')[1]);
      const ciphertext = JSON.stringify(rows(source));
      const file = dir + '/records.sqlite';
      await backup(source.sqlite, file);
      source.sqlite.close();
      expect(unwrapped).toEqual([]);

      const start = await restore();
      expect(verifyAudit() === history).toBe(true);
      target.sqlite.prepare('ATTACH DATABASE ? AS snapshot').run(file);
      target.sqlite.exec('INSERT INTO vault_objects SELECT * FROM snapshot.vault_objects; DETACH DATABASE snapshot');
      // The restored caller policy still distinguishes rotation from data access.
      const wrongRole = vault(target.db, 'rotator');
      await expect(wrongRole.readStored(owner, records[0]!.resource)).rejects.toMatchObject({ httpStatus: 403 });
      expect(unwrapped).toEqual([]);
      const beforeReads = verifyAudit();
      expect(count(beforeReads) - count(history)).toBe(1);
      const restored = vault(target.db);
      for (const { resource, data } of records) {
        const result = await restored.readStored(owner, resource);
        expect(JSON.stringify(result?.data) === JSON.stringify(data)).toBe(true);
      }
      expect(unwrapped).toEqual([1, 2]);
      expect(JSON.stringify(rows(target)) === ciphertext).toBe(true);
      const events = target.sqlite.prepare("SELECT digest FROM audit_events WHERE action='vault.read.authorized'").all();
      expect(events).toHaveLength(3); // each approval to request a data key, even the service refusal
      expect(new Set(events.map(e => e.digest)).size).toBe(2);
      const after = verifyAudit();
      expect(count(after) - count(beforeReads)).toBe(2);
      return {
        synthetic: true, developmentProtector: true, wrongProtectorSealed: true,
        rotationCallerDenied: true, restoredVersions: unwrapped, unchangedObjects: records.length,
        verifiedEventsBefore: count(history), verifiedEventsBeforeReads: count(beforeReads), verifiedEventsAfter: count(after),
        localRestoreMs: Math.ceil(performance.now() - start), estateVerified: false,
      };
    } finally {
      if (source.sqlite.isOpen) source.sqlite.close();
      target.sqlite.close();
    }
  });
  console.log('AKCS isolated restore', JSON.stringify(report));
}, 120_000);
