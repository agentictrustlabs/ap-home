import { buildOrgEntitlement } from '../src/entitlements.js';
import { InMemoryEntitlementResolver } from '@agenticprimitives/entitlements';
import { bindIssuerPublication, type PublicationInstallation, type PublicationVaultHost } from '../src/issuer-publication.js';
import { statusCommitmentCall } from '../src/issuer-publication-journal.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { issuerStatusResources, issuerStatusStore } from '../src/credential-status-store.js';
import { createVaultStatusSource, type VaultStatusSourceOptions } from '../src/issuer-status-projection.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const owner = '0x' + 'ab'.repeat(20);
const issuer = 'eip155:41:' + owner;
const at = 1_790_000_000_000;
const digest = credentialDigestOf({ test: 'credential' });
const issued = 'vault:credential.issued:' + digest;
const status = 'vault:credential.status:' + digest;
const record = { type: 'ap.issuance.v1', digest, privateDetail: 'never public' };
const slots = [{ list: 'token', index: 9 }, { list: 'jose', index: 3 }];
const initial = {
  type: 'CredentialStatusHistoryV1' as const, issuer, credentialDigest: digest,
  issuanceDigest: credentialDigestOf(record), slots, events: [],
};
const fixtureDigest = (sequence: number, histories: readonly unknown[]) => credentialDigestOf({ issuer, sequence, histories });
const opened: ReturnType<typeof sqliteVault>[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.sqlite.close(); });

/** The names of the records opened from every page this vault returns. Fetching a page opens nothing. */
function recordOpens(vault: ReturnType<typeof sqliteVault>['vault']) {
  const names: string[] = [];
  const page = vault.page;
  const noted = <T extends { resource: string; open(): Promise<unknown> }>(row: T): T => ({ ...row, open: () => { names.push(row.resource); return row.open(); } });
  vi.spyOn(vault, 'page').mockImplementation(async (...args) => {
    const got = await page(...args);
    return { ...got, rows: got.rows.map((row) => ({ ...noted(row), companion: row.companion && noted(row.companion) })) };
  });
  return names;
}

async function fixture(history = initial) {
  const db = sqliteVault();
  opened.push(db);
  await db.vault.write({ owner, resource: issued, data: record });
  const store = issuerStatusStore(db.vault, owner, 41);
  await (await store.load(digest)).commit(history);
  const head = { type: 'CredentialStatusHeadV1' as const, issuer, sequence: 4, count: 1,
    inventoryDigest: fixtureDigest(4, [history]) };
  const evidence = {
    head, authenticated: true, finalized: true, pending: false, observedAtMs: at, freshUntilMs: at + 60_000,
  };
  // This stand-in verifies the port receives the exact approved head and the
  // bound history. Studio's interop exercise injects the released Core replay.
  const replay = vi.fn<VaultStatusSourceOptions['restoreSlots']>((supplied, histories) => {
    if (supplied.inventoryDigest !== fixtureDigest(supplied.sequence, histories)) throw Error('head_mismatch');
    return slots.map(slot => ({ ...slot, status: 'suspended' as const, privateDetail: 'never public' }));
  });
  const finality = vi.fn<VaultStatusSourceOptions['readFinalizedHead']>(async () => evidence);
  const access = vi.fn<VaultStatusSourceOptions['authorizeRead']>(async () => true);
  let now = at;
  const options = { vault: db.vault, owner, chainId: 41, expectedLists: ['jose', 'token'], now: () => now,
    authorizeRead: access, readFinalizedHead: finality, restoreSlots: replay };
  const source = createVaultStatusSource(options);
  const expected = { issuer, sequence: head.sequence, count: 1, inventoryDigest: head.inventoryDigest, freshUntilMs: evidence.freshUntilMs };
  return { ...db, source, options, expected, evidence, finality, replay, access, tick: (ms: number) => { now += ms; } };
}

describe.skipIf(!sqliteAvailable)('issuer vault status projection', () => {
  it('requires an authenticated first head, an empty enumeration and a successful replay even for genesis', async () => {
    const db=sqliteVault();
    opened.push(db);
    const {options,evidence}=await fixture();
    const head={type:'CredentialStatusHeadV1' as const,issuer,count:0,sequence:1,
      inventoryDigest:'0x2eb5c4e290c36b902e6a8bfe7a2e7441945d7e1a19a223e4129512b0eb4871c7' as const};
    evidence.head=head;
    const restoreSlots=vi.fn(()=>[]);
    const source=createVaultStatusSource({...options,vault:db.vault,restoreSlots});
    const current=await source.current();
    expect(current?.count).toBe(0);
    expect(await source.restore(current!)).toEqual([]);
    expect(restoreSlots).toHaveBeenCalledWith(head,[]);
    expect(await createVaultStatusSource({...options,restoreSlots}).current()).toBeNull();
    evidence.authenticated=false;
    expect(await source.current()).toBeNull();
    evidence.authenticated=true;
    restoreSlots.mockImplementationOnce(()=>{throw Error('incomplete_inventory');});
    expect(await source.current()).toBeNull();
    evidence.head={...head,inventoryDigest:digest};
    expect(await source.current()).toBeNull();
  });
  it('replays the complete inventory on a cache hit and exposes slots only to restore', async () => {
    const { source, expected, vault, access, finality, replay, evidence } = await fixture();
    const opened = recordOpens(vault), single = vi.spyOn(vault, 'readStored');
    expect(await source.current()).toEqual(expected);
    expect(opened).toEqual([issued, status]);
    expect(replay).toHaveBeenCalledWith(evidence.head, [initial]);
    expect(access.mock.calls.map(([g]) => [g.phase, g.resource])).toEqual([
      ['current', 'vault:credential.status:'], ['enumerate', 'vault:credential.status:'],
      ['read', issued], ['read', status], ['release', 'vault:credential.status:'],
    ]);
    expect(access.mock.calls.every(([req]) => req.issuer === issuer && req.head.issuer === issuer)).toBe(true);
    expect(await source.restore(expected)).toEqual([
      { list: 'jose', index: 3, status: 'suspended' }, { list: 'token', index: 9, status: 'suspended' },
    ]);
    expect(opened).toHaveLength(4);
    // One statement per replay, and no read of a single record.
    expect(vault.page).toHaveBeenCalledTimes(2);
    expect(single).not.toHaveBeenCalled();
    expect(replay).toHaveBeenCalledTimes(2);
    expect(finality.mock.calls).toEqual([[issuer], [issuer], [issuer], [issuer]]);
  });

  it('refuses unverified, stale, future, overlong or pending observations before accessing storage', async () => {
    const { source, evidence, vault, finality, access } = await fixture();
    const enumerate = vi.spyOn(vault, 'page');
    for (const observation of [
      null, ...[{ authenticated: false }, { finalized: false }, { pending: true }, { observedAtMs: at + 1 },
        { freshUntilMs: at }, { freshUntilMs: at + 300_001 }, { observedAtMs: at - 300_000 }]
        .map(part => ({ ...evidence, ...part })),
      ...[{ issuer: 'eip155:42:' + owner }, { count: 0 }, { sequence: 0 }, { inventoryDigest: '0x12' as const }]
        .map(part => ({ ...evidence, head: { ...evidence.head, ...part } })),
    ]) {
      finality.mockResolvedValueOnce(observation);
      expect(await source.current()).toBeNull();
    }
    expect(access).not.toHaveBeenCalled();
    expect(enumerate).not.toHaveBeenCalled();
  });

  it('rechecks prefix and both exact grants before opening either record and rejects withdrawal before release', async () => {
    const { source, expected, access, vault } = await fixture();
    const opened = recordOpens(vault), enumerate = vi.mocked(vault.page);
    for (const denied of ['current', 'enumerate', issued, status, 'release']) {
      access.mockImplementation(async ({ phase, resource }) => resource !== denied && phase !== denied);
      expect(await source.current()).toBeNull();
      await expect(source.restore(expected)).rejects.toThrow('status_projection_unavailable');
      if (denied === 'current' || denied === 'enumerate') expect(enumerate).not.toHaveBeenCalled();
      if (denied !== 'release') expect(opened).toEqual([]);
    }
    expect(opened).toHaveLength(4);
  });

  it('rejects rollback, conflicting finalized inventory at one revision, and stale handles', async () => {
    const { source, expected, evidence, finality, replay } = await fixture();
    const revision = (sequence: number) => ({ ...evidence, head: {
      ...evidence.head, sequence, inventoryDigest: fixtureDigest(sequence, [initial]),
    } });
    expect(await source.current()).toEqual(expected);
    finality.mockResolvedValueOnce(revision(3));
    expect(await source.current()).toBeNull();
    finality.mockResolvedValueOnce({ ...evidence, head: { ...evidence.head, inventoryDigest: credentialDigestOf({fork:1}) } });
    expect(await source.current()).toBeNull();
    expect(await source.current()).toBeNull();
    finality.mockResolvedValue(revision(5));
    expect((await source.current())?.sequence).toBe(5);
    await expect(source.restore(expected)).rejects.toThrow();
    expect(replay).toHaveBeenCalledTimes(2);
  });

  it('refuses a head change, a pending write or expiry during release', async () => {
    const { source, expected, evidence, finality, tick, access } = await fixture();
    finality.mockResolvedValueOnce(evidence).mockResolvedValueOnce({ ...evidence, pending: true });
    expect(await source.current()).toBeNull();
    access.mockImplementation(async ({phase}) => { if (phase === 'release') tick(60_000); return true; });
    await expect(source.restore(expected)).rejects.toThrow();
    tick(-60_000);
    access.mockResolvedValue(true);
    finality.mockResolvedValueOnce(evidence).mockResolvedValueOnce({ ...evidence, head: { ...evidence.head, sequence: 5 } });
    await expect(source.restore(expected)).rejects.toThrow();
  });

  it.each([issued, status])('refuses missing rows even on a cache hit (%s)', async resource => {
    const { source, expected, exec } = await fixture();
    expect(await source.current()).toEqual(expected);
    exec('DELETE FROM vault_objects WHERE resource = ?', resource);
    expect(await source.current()).toBeNull();
    await expect(source.restore(expected)).rejects.toThrow();
  });

  it('refuses a replacement inventory with the same count, paired records and list slots', async () => {
    const { source, vault, expected, exec, replay, evidence } = await fixture();
    expect(await source.current()).toEqual(expected);
    exec('DELETE FROM vault_objects WHERE resource IN (?, ?)', issued, status);
    const other = credentialDigestOf({ test: 'another credential' });
    const replacement = { ...record, digest: other };
    const changed = { ...initial, credentialDigest: other, issuanceDigest: credentialDigestOf(replacement) };
    await vault.write({ owner, resource: issuerStatusResources(other).issued, data: replacement });
    const store = issuerStatusStore(vault, owner, 41);
    expect(await (await store.load(other)).commit(changed)).toBe('written');
    expect(await source.current()).toBeNull();
    expect(replay).toHaveBeenLastCalledWith(evidence.head, [changed]);
    await expect(source.restore(expected)).rejects.toThrow(/^status_projection_unavailable$/);
  });

  it('refuses a changed history under the same name until the authority finalizes the new inventory', async () => {
    const { source, vault, expected, evidence, replay } = await fixture();
    expect(await source.current()).toEqual(expected);
    const changed = { ...initial, events: [{ action: 'suspend' }] };
    const store = issuerStatusStore(vault, owner, 41);
    expect(await (await store.load(digest)).commit(changed)).toBe('written');
    expect(await source.current()).toBeNull();
    expect(replay).toHaveBeenLastCalledWith(evidence.head, [changed]);
    await expect(source.restore(expected)).rejects.toThrow(/^status_projection_unavailable$/);
    evidence.head = { ...evidence.head, sequence: 5, inventoryDigest: fixtureDigest(5, [changed]) };
    expect(await source.current()).toEqual({ ...expected, sequence: 5, inventoryDigest: evidence.head.inventoryDigest });
  });

  it('refuses mutated issuance, scrubs private replay errors and rejects conflicting or missing slots', async () => {
    const { source, expected, replay, vault, options } = await fixture();
    expect(() => createVaultStatusSource({ ...options, expectedLists: ['token', 'token'] })).toThrow('invalid_status_lists');
    replay.mockImplementationOnce(() => { throw Error('private ' + digest); });
    await expect(source.restore(expected)).rejects.toThrow(/^status_projection_unavailable$/);
    const jose = { list:'jose', index:3, status:'valid' as const };
    const token = { list:'token', index:9, status:'valid' as const };
    for (const bad of [[jose], [jose, jose], [jose, {...token, list:'other'}],
        [jose, {...token, index:10}], [jose, {...token, status:'revoked' as const}]]) {
      replay.mockReturnValueOnce(bad);
      await expect(source.restore(expected)).rejects.toThrow();
    }
    await vault.write({ owner, resource: issued, data: { ...record, changed: true } });
    expect(await source.current()).toBeNull();
    await expect(source.restore(expected)).rejects.toThrow();
  });

  it('requires one slot on each configured issuer facet for each credential', async () => {
    const { source, expected } = await fixture({ ...initial, slots: [{ list:'jose', index:3 }, { list:'jose', index:9 }] });
    expect(await source.current()).toBeNull();
    await expect(source.restore(expected)).rejects.toThrow();
  });
});

it.skipIf(!sqliteAvailable)('requires current vault key, publisher delegation, ledger and independent act permission together', async()=>{
  const {vault,replay} = await fixture();
  const profile = {chainId:41,issuer:owner as `0x${string}`,
    resolver:'0x2222222222222222222222222222222222222222' as const,predicate:credentialDigestOf({predicate:'publication'})};
  const head={type:'CredentialStatusHeadV1' as const,issuer,sequence:1,count:1,
    inventoryDigest:fixtureDigest(1,[initial])};
  const anchor=statusCommitmentCall(profile,head);
  let height=1n, allowAct=false, allowKey=true, release=true;
  const publisher='0x'+'cc'.repeat(20);
  const publicationKeyId='issuer-publication:one';
  const grant=vi.fn<PublicationInstallation['grant']>(async q=>q.action!=='release'||release);
  const installation:PublicationInstallation={
    profile,grant,now:()=>at,publisher,publicationKeyId,observerId:'eip155:42:0x'+'dd'.repeat(20),
    expectedLists:['jose','token'],restoreSlots:replay,
    observer:{readObservation:async()=>null,chain:{getChainId:async()=>42,getBlock:async()=>{throw Error();},
      getCode:async()=>undefined,readContract:async()=>null}},
    approveAct:async req=>allowAct && req.operation===digest,
    chain:{getChainId:async()=>41,
      getBlock:async()=>({number:height,hash:credentialDigestOf({block:String(height)}),timestamp:BigInt(at/1000)}),
      readContract:async()=>height===1n?'0x'+'0'.repeat(64) as `0x${string}`:anchor.commitment},
  };
  const audience='https://vault.example.test/mcp';
  const ledger=new InMemoryEntitlementResolver([
    'vault:credential.publication:journal:41','vault:credential.publication:release:'+publicationKeyId,
    'vault:credential.status:',issued,status,
  ].map((resource,i)=>buildOrgEntitlement({issuer:owner,subject:publisher,id:'urn:ap:entitlement:'+i,
    resource,audience,actions:['read','write'],classificationCeiling:'internal',
    purpose:'credential-status-publication',validFromIso:new Date(at-1000).toISOString()})));
  const resolve=vi.fn<PublicationVaultHost['ledger']['resolve']>(q=>ledger.resolve(q));
  const open=vi.fn<PublicationVaultHost['open']>(async()=>{
    if (!allowKey) throw Error('withdrawn_key');
    return vault;
  });
  const host={ledger:{resolve},open,audience};
  expect(()=>bindIssuerPublication({...installation,publisher:owner},host)).toThrow('invalid_publisher');
  const {journal,source,authorizeRelease}=bindIssuerPublication(installation,host);
  await expect(journal.begin(digest,0)).rejects.toThrow('journal_denied');
  allowAct=true;
  expect(await journal.begin(digest,0)).toBe('started');
  height++;
  await journal.finalize(digest,head);
  const current=await source.current();
  expect(current?.inventoryDigest).toBe(head.inventoryDigest);
  // One enumeration, then each record opened under its own grant.
  for(const resource of ['vault:credential.status:',issued,status])expect(open).toHaveBeenCalledWith(owner,resource,'read');
  expect(await authorizeRelease(current!)).toBe(true);
  expect(resolve.mock.lastCall?.[0]).toMatchObject({actor:publisher,principal:owner,audience,
    resource:'vault:credential.publication:release:'+publicationKeyId,action:'write'});
  expect(grant.mock.lastCall?.[0].publisher).toBe(publisher);
  const wrong=bindIssuerPublication(installation,{...host,audience:publicationKeyId});
  expect(await wrong.source.current()).toBeNull();
  resolve.mockResolvedValueOnce({decision:'allow',reason:'matched',matchedCredentials:['restricted'],constraints:{requiresQuorum:true}});
  expect(await source.current()).toBeNull();
  release=false;
  expect(await authorizeRelease(current!)).toBe(false);
  allowKey=false;
  expect(await source.current()).toBeNull();
  allowKey=true;
  resolve.mockResolvedValueOnce({decision:'allow',reason:'matched',matchedCredentials:['partial'],allowedFields:['id']});
  expect(await source.current()).toBeNull();
  resolve.mockResolvedValueOnce({decision:'deny',reason:'revoked',matchedCredentials:[]});
  expect(await source.current()).toBeNull();
  expect(await source.current()).toEqual(current);
});
