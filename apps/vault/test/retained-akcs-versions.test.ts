// D-P0-2. Run the installed AKCS client and Vault envelope implementation
// against two in-memory D1 databases and an isolated service double. This
// exercises recovery of versioned data, not an operator's real service root.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { selectVaultKeyProvider, akcsVaultKeyRef } from '@agenticprimitives/key-custody';
import type { DekWrapper } from '@agenticprimitives/vault';
import { createDemoVault } from '../src/vault.js';
import { versionedAkcsWrapper } from '../src/akcs-vault-versions.js';
import { auditedDekWrapper } from '../src/required-vault-audit.js';
import { d1Available, migratedD1 } from './support/d1.js';

const owner = '0x' + '1'.repeat(40);
const resource = 'vault:member.profile';
const fresh = () => randomBytes(32).toString('base64url');

describe.skipIf(!d1Available)('retained AKCS versions', () => {
  it('restores a prior and current version with a cold key cache and refuses an incomplete restore', async () => {
    const original = migratedD1();
    const restored = migratedD1();
    const keyId = crypto.randomUUID();
    const protectionLevel = 'CVM_WRAPPED';
    let active = 1;
    let rootAvailable = true;
    let database = new Map<string, { version: number; plaintext: string; aad: unknown }>();
    const requests: number[] = [];
    const simulated: typeof fetch = async (url, init) => {
      const input = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      if (String(url).endsWith('/generate')) {
        expect(input.purpose).toBe('vault-kek:' + owner);
        const plaintext = fresh(), wrappedDataKey = fresh();
        database.set(wrappedDataKey, { version: active, plaintext, aad: input.aadContext });
        return Response.json({ keyId, keyVersion: active, wrappedDataKey, plaintextDataKey: plaintext, protectionLevel });
      }
      expect(String(url)).toBe('https://akcs.invalid/v1/data-keys/unwrap');
      requests.push(input.keyVersion);
      const entry = database.get(input.wrappedDataKey);
      if (!rootAvailable || !entry || input.keyId !== keyId || entry.version !== input.keyVersion) {
        return Response.json({ error: { code: 'unavailable' } }, { status: 404 });
      }
      expect(input.aadContext).toEqual(entry.aad);
      return Response.json({ plaintextDataKey: entry.plaintext, protectionLevel });
    };
    const open = (db: D1Database) => {
      const provider = selectVaultKeyProvider({
        kmsKeyRef: akcsVaultKeyRef(owner),
        agenticKms: { baseUrl: 'https://akcs.invalid', tenantId: 'fixture', fetch: simulated,
          tokenProvider: async () => 'synthetic', maxRetries: 0 },
      });
      return createDemoVault(db, versionedAkcsWrapper(owner, auditedDekWrapper(db, provider)));
    };
    const other = 'vault:library.file';
    const first = { value: crypto.randomUUID() }, second = { value: crypto.randomUUID() };
    try {
      const source = open(original.db);
      await source.write({ owner, resource, data: first });
      active = 2;
      await source.write({ owner, resource: other, data: second });
      const snapshot = 'SELECT * FROM vault_objects ORDER BY resource';
      const rows = original.sqlite.prepare(snapshot).all();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        restored.sqlite.prepare(`INSERT INTO vault_objects
          (owner_address,resource,classification,ciphertext_b64,wrapped_dek_b64,crypto_meta,created_at,updated_at,deleted_at,rev)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.owner_address!, row.resource!, row.classification!, row.ciphertext_b64!,
            row.wrapped_dek_b64!, row.crypto_meta!, row.created_at!, row.updated_at!, row.deleted_at ?? null, row.rev!);
      }
      const backup = structuredClone(database);
      database.clear();
      rootAvailable = false;
      // No read occurred before the restoration. An in-memory data key
      // cannot hide a missing service database, older version or root.
      expect(requests).toEqual([]);
      const vault = open(restored.db);
      database = new Map([...backup].filter(([, r]) => r.version === 2));
      await expect(vault.read({ owner, resource: other })).rejects.toThrow();
      rootAvailable = true;
      await expect(vault.read({ owner, resource })).rejects.toThrow();
      expect((await vault.read({ owner, resource: other }))?.data).toEqual(second);
      expect(requests).toEqual([2, 1, 2]);
      database = backup;
      expect((await vault.readStored(owner, resource))?.data).toEqual(first);
      expect(requests).toEqual([2, 1, 2, 1]);
      expect(restored.sqlite.prepare(snapshot).all()).toEqual(rows);
    } finally { original.sqlite.close(); restored.sqlite.close(); }
  });

  it.each([{ keyId: '' }, { keyId: 'undefined' }, { keyVersion: '0' }, { keyVersion: '01' },
    { keyVersion: '9007199254740992' }, { encryptedDataKey: new Uint8Array() }])(
    'refuses an unusable version before replacing an object or requesting unwrap (%j)', async bad => {
      const good = { keyId: 'one', keyVersion: '1', encryptedDataKey: new Uint8Array(32), plaintextDataKey: randomBytes(32) };
      const generate = vi.fn().mockResolvedValueOnce(good).mockResolvedValue({ ...good, ...bad });
      const unwrap = vi.fn();
      const wrapper = versionedAkcsWrapper(owner, { generateSessionDataKey: generate, decryptSessionDataKey: unwrap });
      const { sqlite, db } = migratedD1();
      const vault = createDemoVault(db, wrapper);
      try {
        await vault.write({ owner, resource, data: { value: 1 } });
        const before = sqlite.prepare('SELECT * FROM vault_objects').all();
        await expect(vault.write({ owner, resource, data: { value: 2 } })).rejects.toThrow('Unusable AKCS');
        expect(sqlite.prepare('SELECT * FROM vault_objects').all()).toEqual(before);
        await expect(wrapper.decryptSessionDataKey({ ...good, ...bad, aadContext: { owner } })).rejects.toThrow('Unusable AKCS');
        expect(unwrap).not.toHaveBeenCalled();
      } finally { sqlite.close(); }
    },
  );

  it('does not open or generate a key for another owner', async () => {
    const generate = vi.fn(), unwrap = vi.fn();
    const wrapper = versionedAkcsWrapper(owner, { generateSessionDataKey: generate, decryptSessionDataKey: unwrap } as DekWrapper);
    const aadContext = { owner: '0x' + '2'.repeat(40) };
    await expect(wrapper.generateSessionDataKey({ aadContext })).rejects.toThrow('owner mismatch');
    await expect(wrapper.decryptSessionDataKey({ aadContext, keyId: 'one', keyVersion: '1', encryptedDataKey: new Uint8Array(32) }))
      .rejects.toThrow('owner mismatch');
    expect(generate).not.toHaveBeenCalled();
    expect(unwrap).not.toHaveBeenCalled();
  });
});
