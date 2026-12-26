import { describe, expect, it, vi } from 'vitest';
import { VAULT_PAGE_ROWS } from '../src/db.js';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { readVaultRecordData, writeVaultRecord } from '../src/catalog-store.js';
import { issuerStatusStore, sealedRecords } from '../src/credential-status-store.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const owner = '0x' + 'ab'.repeat(20);
const digest = credentialDigestOf({ test:'fixture' });
const issued = 'vault:credential.issued:' + digest;
const resource = 'vault:credential.status:' + digest;
const record = { type:'ap.issuance.v1',digest,issuedAt:'2026-12-21T12:00:00Z' };
const initial = { type:'CredentialStatusHistoryV1' as const, issuer:'eip155:41:'+owner, credentialDigest:digest,
  issuanceDigest:credentialDigestOf(record), events:[] };
const event = { after:'suspended',revision:1 };

async function fixture() {
  const db = sqliteVault();
  await db.vault.write({ owner,resource:issued,data:record });
  const store = issuerStatusStore(db.vault,owner,41);
  return { ...db,store };
}

describe.skipIf(!sqliteAvailable)('issuer status in the encrypted vault', () => {
  it('commits with both revisions guarded and reconstructs from storage without any process state', async () => {
    const { store, vault, sqlite } = await fixture();
    const a = await store.load(digest);
    const b = await store.load(digest);
    expect(a.history).toBeNull();
    expect(await a.commit(initial)).toBe('written');
    expect(await b.commit(initial)).toBe('conflict');
    const left = await store.load(digest);
    const right = await store.load(digest);
    const next = { ...initial,events:[event] };
    expect(await left.commit(next)).toBe('written');
    expect(await right.commit({ ...initial,events:[{after:'revoked'}] })).toBe('conflict');
    expect(await issuerStatusStore(vault,owner,41).histories()).toEqual([next]);
    const row = sqlite.prepare('SELECT * FROM vault_objects WHERE resource = ?').get(resource);
    expect(row?.rev).toBe(1);
    expect(JSON.stringify(row)).not.toContain('suspended');
    await expect((await store.load(digest)).commit({ ...initial,events:[{},event] })).rejects.toThrow('status_history_rewrite');
  });
  it('does not let an ordinary record operation overwrite, delete or read a history', async () => {
    const { store,vault } = await fixture();
    await (await store.load(digest)).commit(initial);
    for (const data of [null,{},initial]) {
      expect(await writeVaultRecord(vault,owner,'credential.status:'+digest,data)).toMatchObject({ok:false,error:'status_history_reserved'});
    }
    expect(await readVaultRecordData(vault,owner,resource)).toBeNull();
    expect(await store.histories()).toEqual([initial]);
  });
  it('reserves publication receipts against ordinary reads, writes and deletion', async () => {
    const { vault } = await fixture();
    const type = 'credential.publication:' + digest;
    const key = 'vault:'+type;
    await vault.write({owner,resource:key,data:{protected:true}});
    for (const data of [{},null]) {
      expect(await writeVaultRecord(vault,owner,type,data)).toMatchObject({ok:false,error:'status_history_reserved'});
    }
    expect(await readVaultRecordData(vault,owner,key)).toBeNull();
    expect((await vault.readStored(owner,key))?.data).toEqual({protected:true});
  });
  it('refuses wrong issuer, wrong credential, withdrawn issuance and tombstones', async () => {
    const { store,vault } = await fixture();
    const a = await store.load(digest);
    await expect(a.commit({ ...initial, issuer:'eip155:9:'+owner })).rejects.toThrow('status_binding_mismatch');
    await expect(a.commit({ ...initial, credentialDigest:credentialDigestOf({}) })).rejects.toThrow('status_binding_mismatch');
    await vault.write({owner,resource:issued,data:null});
    expect(await a.commit(initial)).toBe('conflict');
    await expect(store.load(digest)).rejects.toThrow('status_issuance_missing');
    await vault.write({owner,resource:issued,data:record});
    await (await store.load(digest)).commit(initial);
    await vault.write({owner,resource,data:null});
    await expect(store.load(digest)).rejects.toThrow('status_history_deleted');
  });
  it('reads every live record under a prefix in one statement per page, with its companion, and nothing beside it', async () => {
    const { vault, sqlite, exec } = await fixture();
    const [sealed] = (sqlite.prepare('SELECT * FROM vault_objects LIMIT 1').all()) as Record<string, string>[];
    const put = (o: string, name: string) => exec('INSERT INTO vault_objects (owner_address, resource, classification, ciphertext_b64, wrapped_dek_b64, crypto_meta) VALUES (?,?,?,?,?,?)',
      o, name, sealed!.classification!, sealed!.ciphertext_b64!, sealed!.wrapped_dek_b64!, sealed!.crypto_meta!);
    const n = VAULT_PAGE_ROWS * 2 + 2, id = (i: number) => String(i).padStart(5, '0');
    for (let i = 0; i < n; i++) { put(owner, 'vault:p:' + id(i)); if (i % 2) put(owner, 'vault:q:' + id(i)); }
    await vault.tombstone(owner, 'vault:p:' + id(3));
    for (const beside of ['vault:p', 'vault:p;', 'vault:pp:1', 'vault:o:1', 'vault:q:x']) put(owner, beside);
    put('0x' + 'cd'.repeat(20), 'vault:p:' + id(0) + 'x');
    const page = vi.spyOn(vault, 'page');
    const rows = await sealedRecords(vault, owner, 'vault:p:', 'vault:q:');
    expect(page).toHaveBeenCalledTimes(3);
    expect(rows.map((r) => r.resource)).toEqual(Array.from({ length: n }, (_, i) => 'vault:p:' + id(i)).filter((r) => r !== 'vault:p:' + id(3)));
    expect(rows.every((r) => { const i = Number(r.resource.slice(8)); return i % 2 ? r.companion?.resource === 'vault:q:' + id(i) : r.companion === null; })).toBe(true);
    // Bytes stored under a name they were not sealed for do not open.
    await expect(rows[0]!.open()).rejects.toThrow();
    // The key range is served by the primary key, not by reading the owner's whole vault.
    exec('CREATE INDEX idx_vault_objects_owner ON vault_objects (owner_address) WHERE deleted_at IS NULL');   // as migration 0005
    const prepare = vi.spyOn(sqlite, 'prepare');
    await vault.page(owner, 'vault:p:', { companion: 'vault:q:' });
    const sql = prepare.mock.calls[0]![0];
    prepare.mockRestore();
    const plan = JSON.stringify(sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all('vault:q:', 9, owner, 'vault:p:', 'vault:p;', '', 5));
    expect(plan).toMatch(/SEARCH s .*owner_address=\? AND resource>\? AND resource<\?/);
    expect(plan).toMatch(/SEARCH c .*owner_address=\? AND resource=\?/);
  });
  it('opens a page’s records with the checks of a single read: a tombstoned companion says it is deleted', async () => {
    const { store, vault } = await fixture();
    await (await store.load(digest)).commit(initial);
    await vault.write({ owner, resource: issued, data: null });
    const [row] = await sealedRecords(vault, owner, 'vault:credential.status:', 'vault:credential.issued:');
    expect(await row!.companion!.open()).toEqual({ data: null, rev: -2, deleted: true });
    expect(await row!.open()).toEqual(await vault.readStored(owner, resource));
    await expect(store.histories()).rejects.toThrow('status_issuance_missing');
  });
});
