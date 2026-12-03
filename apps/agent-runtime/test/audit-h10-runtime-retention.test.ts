// aims-w2 H10 — the runtime's audit table is RETAINED by the same job as the vault's (`@ap-home/shared/audit-retention`,
// one implementation), into its own bucket, as its own archive format — and retention never breaks the chain: the
// archived rows are verified as one stretch of it before anything is deleted, the manifest records the join, and the rows
// that stay re-join it from the manifest's last archived hash to the anchored head.
// Real: the chain writer, the retention job, R2's lock rule (in the fake), SQLite in D1's shape, `verifyAuditChain`.
import { describe, it, expect, beforeEach } from 'vitest';
import { AuditChainWriter, runRuntimeAuditRetention, runtimeAuditHealth, verifyRetainedChain, RUNTIME_ARCHIVE_FORMAT } from '../src/audit-chain.js';
import { gunzipBytes, resetHealthCache, D1_CAP_BYTES } from '@ap-home/shared/audit-retention';
import { sqliteD1, memoryHeadStore, FakeR2, type SqliteD1 } from './helpers/audit-store.js';

const UNIT = 'runtime:test';
const NOW = new Date('2026-12-03T12:00:00.000Z');
const DAY = 86_400_000;
let d: SqliteD1; let heads: ReturnType<typeof memoryHeadStore>; let r2: FakeR2; let clock: number;
const writer = () => new AuditChainWriter(d.db as never, heads, UNIT, () => clock);
const env = () => ({ OPS: d.db, AUDIT_ARCHIVE: r2 as unknown as R2Bucket, ESTATE_ID: 'test' });
const retain = (o: { now?: Date; maxParts?: number; partRows?: number } = {}) => runRuntimeAuditRetention(env() as never, { now: o.now ?? NOW, sleep: async () => undefined, ...(o.maxParts ? { maxParts: o.maxParts } : {}), ...(o.partRows ? { partRows: o.partRows } : {}) });
const count = () => Number((d.sqlite.prepare('SELECT count(*) AS n FROM audit_events').get() as { n: number }).n);
const seqs = () => (d.sqlite.prepare('SELECT chain_seq AS s FROM audit_events ORDER BY chain_seq').all() as Array<{ s: number }>).map((x) => x.s);
const manifests = () => r2.keys('audit_events/manifests/');
const manifest = (k: string) => JSON.parse(new TextDecoder().decode(r2.objects.get(k)!)) as Record<string, any>;

/** `old` rows 40 days back, then `fresh` rows today, through the real writer (so every row is chained). */
async function seed(old: number, fresh: number) {
  const w = writer();
  clock = NOW.getTime() - 40 * DAY;
  for (let i = 0; i < old; i++) { await w.append({ id: `old-${i}`, timestamp: '', action: 'harness.act.begin', outcome: 'success', posture: { i } }); clock += 1000; }
  clock = NOW.getTime() - 60_000;
  for (let i = 0; i < fresh; i++) { await w.append({ id: `new-${i}`, timestamp: '', action: 'harness.step.executed', outcome: 'success', posture: { i } }); clock += 1000; }
  return w;
}

beforeEach(() => { d = sqliteD1(); heads = memoryHeadStore(); r2 = new FakeR2(); resetHealthCache(); d.sizeAfter = 1_000_000; });

describe('runtime audit retention', () => {
  it('archives the old stretch, prunes it by id, and the rows that stay re-join the chain across the manifest (authenticated)', async () => {
    await seed(30, 5);
    const st = await retain();
    expect(st?.outcome, st?.error ?? '').toBe('archived_and_pruned');
    expect(st?.rowsDeleted).toBe(30);
    expect(seqs()).toEqual([30, 31, 32, 33, 34]);
    const m = manifest(manifests()[0]!);
    expect(m.format).toBe(RUNTIME_ARCHIVE_FORMAT);
    expect(m.chainJoin.unit).toBe(UNIT);
    expect(m.chainJoin.lastArchived.seq).toBe(29);
    expect(m.chainJoin.firstRetained.seq).toBe(30);
    expect(m.chainJoin.firstRetained.prevHash).toBe(m.chainJoin.lastArchived.entryHash);
    const v = await verifyRetainedChain(d.db as never, UNIT, m.chainJoin, heads.peek()!);
    expect(v.status).toBe('authenticated');
  });
  it('NEGATIVE TWIN: the pruned chain does NOT verify from the genesis — only from the manifest\'s join', async () => {
    await seed(30, 5); await retain();
    expect((await verifyRetainedChain(d.db as never, UNIT, null, heads.peek()!)).status).toBe('broken');
  });
  it('a second prune joins the first manifest and the chain still verifies to the head', async () => {
    await seed(30, 0);
    clock = NOW.getTime() - 20 * DAY;
    const w = writer();
    for (let i = 0; i < 10; i++) { await w.append({ id: `mid-${i}`, timestamp: '', action: 'x', outcome: 'success' }); clock += 1000; }
    expect((await retain({ now: new Date(NOW.getTime() - 5 * DAY) }))?.outcome).toBe('archived_and_pruned'); // old rows (seq 0..29)
    expect((await retain({ now: new Date(NOW.getTime() + 15 * DAY) }))?.outcome).toBe('archived_and_pruned'); // mid rows but the head
    const [m1, m2] = manifests().map(manifest);
    expect(m2!.chainJoin.firstArchived.prevHash).toBe(m1!.chainJoin.lastArchived.entryHash);
    expect(m2!.previousManifest.sha256).toBeTruthy();
    expect(seqs()).toEqual([39]);
    expect((await verifyRetainedChain(d.db as never, UNIT, m2!.chainJoin, heads.peek()!)).status).toBe('authenticated');
  });
  it('the chain\'s newest row is never archived, however old it is (the chain always continues from a row that is there)', async () => {
    await seed(10, 0);
    const st = await retain();
    expect(st?.rowsDeleted).toBe(9);
    expect(seqs()).toEqual([9]);
    await writer().append({ id: 'after', timestamp: '', action: 'x', outcome: 'success' });
    expect(seqs()).toEqual([9, 10]);
  });
  it('an archived row edited in place (posture) is caught BEFORE the delete: nothing is deleted, the failure is loud', async () => {
    await seed(30, 5);
    d.sqlite.prepare(`UPDATE audit_events SET posture_json = '{"i":999}' WHERE chain_seq = 7`).run();
    const st = await retain();
    expect(st?.outcome).toBe('failed');
    expect(st?.stage).toBe('verify-chain');
    expect(st?.error).toMatch(/do not verify as one chain/);
    expect(count()).toBe(35);
    expect(manifests()).toEqual([]);
  });

  describe('failure twins: nothing is deleted', () => {
    it('R2 down', async () => {
      await seed(30, 5); r2.unreachable = true;
      const st = await retain();
      expect(st?.outcome).toBe('failed');
      expect(count()).toBe(35);
    });
    it('NEGATIVE TWIN: R2 up — the same rows are pruned', async () => {
      await seed(30, 5);
      expect((await retain())?.rowsDeleted).toBe(30);
    });
    it('read-back mismatch', async () => {
      await seed(30, 5); r2.corruptGet = (k) => k.startsWith('audit_events/parts/');
      const st = await retain();
      expect(st?.outcome).toBe('failed');
      expect(st?.error).toMatch(/sha256 mismatch|size/);
      expect(count()).toBe(35);
    });
    it('no bucket bound: not pruned, and said every run', async () => {
      await seed(30, 5);
      const st = await runRuntimeAuditRetention({ OPS: d.db, ESTATE_ID: 'test' } as never, { now: NOW });
      expect(st?.outcome).toBe('disabled_no_bucket');
      expect(count()).toBe(35);
    });
  });

  it('the delete is by archived ID: a row in the archived rowid range but not in the part survives', async () => {
    await seed(30, 5);
    // Space the rowids out (10, 20, …) so a gap exists inside the archived range.
    d.sqlite.exec('UPDATE audit_events SET rowid = rowid + 100000'); d.sqlite.exec('UPDATE audit_events SET rowid = (rowid - 100000) * 10');
    // A row with an old timestamp, inserted between the archive and the delete, at rowid 15 — inside the archived range.
    r2.beforeManifestPut = async () => {
      d.sqlite.prepare(`INSERT INTO audit_events (rowid, id, timestamp, action, outcome, chain_unit, chain_seq, chain_prev_hash, chain_entry_hash) VALUES (15, 'intruder', '2020-01-01T00:00:00.000Z', 'x', 'success', 'runtime:other', 0, 'p', 'h')`).run();
    };
    const st = await retain();
    expect(st?.outcome).toBe('archived_and_pruned');
    expect(d.sqlite.prepare(`SELECT id FROM audit_events WHERE id = 'intruder'`).get()).toBeTruthy();
  });
  it('overlap: two runs at once ⇒ one manifest, one chain; the loser deletes nothing', async () => {
    await seed(30, 5);
    const [a, b] = await Promise.all([retain(), retain({ now: new Date(NOW.getTime() + 60_000) })]);
    const outcomes = [a?.outcome, b?.outcome].sort();
    expect(manifests()).toHaveLength(1);
    expect(outcomes).toContain('archived_and_pruned');
    expect(count()).toBe(5);
    expect(seqs()).toEqual([30, 31, 32, 33, 34]);
  });
});

describe('/health reports the audit store', () => {
  it('size and the last run, with alarms at 70 % and 90 % of the D1 cap', async () => {
    await seed(3, 1);
    d.sizeAfter = Math.round(D1_CAP_BYTES * 0.75);
    await retain();
    const h = await runtimeAuditHealth({ ...env(), AUDIT_CHAIN: {} } as never, NOW.getTime());
    expect(h.alarm).toBe('over 70% of the D1 cap');
    expect((h.store as { bound: boolean }).bound).toBe(true);
    expect((h.lastRun as { outcome: string }).outcome).toBe('archived_and_pruned');
    resetHealthCache(); d.sizeAfter = Math.round(D1_CAP_BYTES * 0.95);
    await retain({ now: new Date(NOW.getTime() + 3600_000) });
    expect((await runtimeAuditHealth(env() as never, NOW.getTime())).alarm).toBe('over 90% of the D1 cap');
  });
  it('NEGATIVE TWIN: a small database raises no alarm; no bucket says the table is not pruned', async () => {
    await seed(3, 1); await retain();
    expect((await runtimeAuditHealth(env() as never, NOW.getTime())).alarm).toBeNull();
    resetHealthCache();
    const h = await runtimeAuditHealth({ OPS: d.db } as never, NOW.getTime());
    expect(h.note).toMatch(/not pruned/);
    expect((h.store as { bound: boolean }).bound).toBe(false);
  });
  it('archived parts are the runtime\'s columns, posture and chain stamp included', async () => {
    await seed(3, 1); await retain();
    const part = r2.keys('audit_events/parts/')[0]!;
    const line = JSON.parse(new TextDecoder().decode(await gunzipBytes(r2.objects.get(part)!)).split('\n')[0]!);
    expect(Object.keys(line)).toEqual(expect.arrayContaining(['rowid', 'posture_json', 'chain_unit', 'chain_seq', 'chain_prev_hash', 'chain_entry_hash']));
  });
});
