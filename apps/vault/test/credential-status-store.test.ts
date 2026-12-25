import { describe, expect, it } from 'vitest';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { readVaultRecordData, writeVaultRecord } from '../src/catalog-store.js';
import { issuerStatusStore } from '../src/credential-status-store.js';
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
});
