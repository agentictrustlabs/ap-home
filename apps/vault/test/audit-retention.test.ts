// Audit retention (2026-12-03): archive → read back → hash-linked manifest → bounded delete. Real SQL on node:sqlite
// (the repo's D1 fake), an in-memory R2 that enforces the production bucket's lock rule (no overwrite under audit_events/).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { migratedD1, d1Available } from './support/d1.js';
import { FakeR2 } from '@ap-home/shared/fixtures/fake-r2';
import {
  runAuditRetention, retentionHealth, resetHealthCache, HEALTH_STALE_MS, CLAIM_PREFIX, CLAIM_STALE_MS, sha256Hex, gzipBytes, gunzipBytes, cutoffFor, manifestKeyFor, resolveRetentionDays,
  AUDIT_RETENTION_DAYS_DEFAULT, AUDIT_RETENTION_MIN_DAYS, DELETE_BATCH, STATUS_KEY, MANIFEST_PREFIX, ARCHIVE_FORMAT,
} from '../src/audit-retention.js';

const NOW = new Date('2026-12-03T12:00:30.000Z');
const CUTOFF = '2026-11-03T12:00:00.000Z';
const noSleep = async () => {};


let sqlite: ReturnType<typeof migratedD1>['sqlite'];
let rawDb: D1Database;
let sizeAfter: number | undefined;
let failDeletes = false;
let beforeDelete: (() => void) | null = null;
let dbQueries = 0;
let seen: { sql: string; args: unknown[] }[] = [];
let r2: FakeR2;

/** D1 over the fake: reports `size_after` on every run() and can refuse DELETEs. */
function wrapDb(db: D1Database): D1Database {
  return {
    prepare(sql: string) {
      dbQueries++;
      const inner = (db as any).prepare(sql);
      const w: any = {
        bind(...a: unknown[]) { inner.bind(...a); seen.push({ sql, args: a }); return w; },
        async run() {
          if (failDeletes && /^\s*DELETE/i.test(sql)) throw new Error('D1 DB is overloaded (simulated)');
          if (beforeDelete && /^\s*DELETE/i.test(sql)) { const f = beforeDelete; beforeDelete = null; f(); }
          const r = await inner.run();
          return { ...r, meta: { ...r.meta, ...(sizeAfter === undefined ? {} : { size_after: sizeAfter }) } };
        },
        first: () => inner.first(), all: () => inner.all(),
      };
      return w;
    },
  } as unknown as D1Database;
}

const insert = (id: string, ts: string) => sqlite.prepare("INSERT INTO audit_events (id, timestamp, action, outcome, correlation_id, context_json) VALUES (?, ?, 'a.b', 'success', 'c', '{\"k\":1}')").run(id, ts);
const count = (where = "action = 'a.b'") => Number((sqlite.prepare(`SELECT count(*) n FROM audit_events WHERE ${where}`).get() as { n: number }).n);
let tag = 0;
const seed = (old: number, fresh = 5, atCutoff = 1) => {
  const t = `${tag++}`;
  for (let i = 0; i < old; i++) insert(`old-${t}-${i}`, new Date(Date.parse(CUTOFF) - (i + 1) * 60_000).toISOString());
  for (let i = 0; i < atCutoff; i++) insert(`at-${t}-${i}`, CUTOFF);
  for (let i = 0; i < fresh; i++) insert(`new-${t}-${i}`, new Date(Date.parse(CUTOFF) + (i + 1) * 3_600_000).toISOString());
};
const env = (over: Record<string, unknown> = {}) => ({ DB: wrapDb(rawDb), AUDIT_ARCHIVE: r2 as unknown as R2Bucket, ESTATE_ID: 'test', ...over }) as never;
const run = (e = env(), o: Record<string, unknown> = {}) => runAuditRetention(e, { now: NOW, sleep: noSleep, ...o });
const archivedIds = async (): Promise<string[]> => {
  const out: string[] = [];
  for (const k of r2.keys('audit_events/parts/')) for (const l of new TextDecoder().decode(await gunzipBytes(r2.objects.get(k)!)).trim().split('\n')) out.push(JSON.parse(l).id);
  return out;
};
const parseManifest = (key: string) => JSON.parse(new TextDecoder().decode(r2.objects.get(key)!));

beforeEach(() => {
  const d = migratedD1(); sqlite = d.sqlite; rawDb = d.db; tag = 0;
  sizeAfter = 1_000_000; failDeletes = false; beforeDelete = null; dbQueries = 0; seen = []; resetHealthCache(); r2 = new FakeR2();
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe.skipIf(!d1Available)('audit retention', () => {

  // 2026-12-04, faithnet first run: the probe for "is any old row left?" was planned as a scan of the rowid primary key with a
  // timestamp filter, so with 2.3M newer rows it read them all and D1 answered "DB is overloaded". The shape: a few old rows,
  // many newer rows after them, run to the end. Every statement of the run that filters by the cutoff must be bounded: by the
  // timestamp index, or by a rowid window with an upper bound — never an open-ended rowid scan.
  it('no statement of a run is an open-ended rowid scan filtered by timestamp (the 2.3M-row overload)', async () => {
    seed(30, 4000);
    await run();
    const filtered = seen.filter((q) => /FROM audit_events/i.test(q.sql) && /timestamp\s*<\s*\?/i.test(q.sql));
    expect(filtered.length).toBeGreaterThan(2);
    for (const q of filtered) {
      const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...(q.args as never[])) as { detail: string }[]).map((r) => r.detail).join(' | ');
      expect(plan, q.sql).not.toMatch(/INTEGER PRIMARY KEY \(rowid>\?\)/);
    }
    // the probe in particular: it uses the timestamp index
    const probe = filtered.find((q) => /min\(rowid\)/.test(q.sql))!;
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${probe.sql}`).all(...(probe.args as never[])) as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan).toMatch(/idx_audit_events_timestamp/);
  });
  it('NEGATIVE TWIN: the old probe form IS an open-ended rowid scan on the same table (what the test catches)', () => {
    seed(30, 4000);
    const plan = (sqlite.prepare("EXPLAIN QUERY PLAN SELECT rowid AS r FROM audit_events WHERE rowid >= ? AND timestamp < ? ORDER BY rowid LIMIT 1").all(0, CUTOFF) as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan).toMatch(/INTEGER PRIMARY KEY \(rowid>\?\)/);
  });
  it('archives and prunes exactly the old rows; the first manifest says it is the first', async () => {
    seed(10);
    const st = await run();
    expect(st).toMatchObject({ outcome: 'archived_and_pruned', rowsArchived: 10, rowsDeleted: 10, more: false, cutoff: CUTOFF });
    expect(count()).toBe(6);                                   // 5 newer + the one AT the cutoff
    expect(count("timestamp < '" + CUTOFF + "'")).toBe(0);
    const keys = r2.keys(MANIFEST_PREFIX);
    expect(keys).toEqual([manifestKeyFor(CUTOFF)]);
    expect(keys[0]).toBe('audit_events/manifests/cutoff-2026-11-03T12-00-00.000Z.json');
    const m = parseManifest(keys[0]);
    expect(m).toMatchObject({ format: ARCHIVE_FORMAT, table: 'audit_events', totalRows: 10, previousManifest: null, sequence: { first: true } });
    expect(m.parts).toHaveLength(1);
    expect(m.rowFormat.columns[0]).toBe('rowid');
    // the part is gzip NDJSON, keys in column order, and the manifest digests are the real digests
    const p = m.parts[0];
    expect(p.key).toMatch(/^audit_events\/parts\/2026-12-03\/rowid-\d{10}-\d{10}\.ndjson\.gz$/);
    const stored = r2.objects.get(p.key)!;
    expect(await sha256Hex(stored)).toBe(p.sha256Stored);
    const plain = await gunzipBytes(stored);
    expect(await sha256Hex(plain)).toBe(p.sha256Uncompressed);
    const lines = new TextDecoder().decode(plain).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(10);
    expect(Object.keys(lines[0])).toEqual(m.rowFormat.columns);
    expect(lines.map((l) => l.id).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `old-0-${i}`).sort());
    expect(m.partsDigest.value).toBe(await sha256Hex(new TextEncoder().encode(JSON.stringify(m.parts))));
  });

  it('links each new manifest to the previous one by key and sha256, starting from the manual manifest', async () => {
    // the manual archive's manifest, as it sits in the bucket (its rows are long deleted: nothing pending)
    const prevKey = 'audit_events/manifests/cutoff-2026-10-03T22-15-00.000Z.json'; // (faithnet's real head is ...2026-11-03T22-15-00.000Z; a test clock earlier than that needs an earlier key)
    const prevBytes = new TextEncoder().encode(JSON.stringify({ format: ARCHIVE_FORMAT, cutoff: { iso: '2026-11-03T22:15:00.000Z' }, firstRowid: 1, lastRowid: 7276102, totalRows: 7276102, parts: [], previousManifest: null }));
    await r2.put(prevKey, prevBytes);
    seed(4, 5, 0);
    const st = await run();
    expect(st.outcome).toBe('archived_and_pruned');
    const m = parseManifest(manifestKeyFor(CUTOFF));
    expect(m.previousManifest).toEqual({ key: prevKey, sha256: await sha256Hex(prevBytes) });
    expect(m.sequence).toBeUndefined();
    // a second archive links to THIS one
    const later = new Date(NOW.getTime() + 3_600_000);
    // new old rows relative to the later cutoff: re-time three rows into the window the later cutoff newly covers
    sqlite.prepare("UPDATE audit_events SET timestamp = ? WHERE id IN ('new-0-0','new-0-1','new-0-2')").run('2026-11-03T12:30:00.000Z');
    const st2 = await run(env(), { now: later });
    expect(st2).toMatchObject({ outcome: 'archived_and_pruned', rowsArchived: 3 });
    const keys = r2.keys(MANIFEST_PREFIX);
    expect(keys).toHaveLength(3);
    const m2 = parseManifest(keys[2]);
    expect(m2.previousManifest.key).toBe(keys[1]);
    expect(m2.previousManifest.sha256).toBe(await sha256Hex(r2.objects.get(keys[1])!));
  });

  it('refuses a manifest that would sort before the chain head, deleting nothing', async () => {
    await r2.put('audit_events/manifests/cutoff-2027-01-01T00-00-00.000Z.json', JSON.stringify({ format: ARCHIVE_FORMAT, cutoff: { iso: '2027-01-01T00:00:00.000Z' }, firstRowid: 0, lastRowid: 0, totalRows: 0, parts: [], previousManifest: null }));
    seed(3);
    const st = await run();
    expect(st.outcome).toBe('failed');
    expect(st.error).toMatch(/out of order/);
    expect(count()).toBe(9);
  });

  it('keeps a row at exactly the cutoff', async () => {
    seed(3, 2, 2);
    await run();
    expect(count("timestamp = '" + CUTOFF + "'")).toBe(2);
    expect(count()).toBe(4);
  });

  it('touches no table but audit_events', async () => {
    seed(5);
    sqlite.prepare("INSERT INTO token_usage (jti, first_seen) VALUES ('j', '2020-01-01 00:00:00')").run();
    await run();
    expect(Number((sqlite.prepare('SELECT count(*) n FROM token_usage').get() as { n: number }).n)).toBe(1);
  });

  describe('twins — nothing is deleted unless the archive verifies', () => {
    it('R2 write fails', async () => {
      seed(10); r2.failPut = true;
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(st.error).toMatch(/R2 put failed/);
      expect(count()).toBe(16);
    });
    it('R2 unreachable', async () => {
      seed(10); r2.unreachable = true;
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(count()).toBe(16);
    });
    it('read-back digest mismatch', async () => {
      seed(10); r2.corruptGet = (k) => k.startsWith('audit_events/parts/');
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(st.error).toMatch(/mismatch|differ|sha256/i);
      expect(count()).toBe(16);
      expect(r2.keys(MANIFEST_PREFIX)).toEqual([]);              // no manifest for an unverified archive
    });
    it('a put that reports success but stored nothing', async () => {
      seed(10); r2.dropPut = true;
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(count()).toBe(16);
    });
    it('a manifest that reads back different', async () => {
      seed(10); r2.corruptGet = (k) => k.startsWith(MANIFEST_PREFIX);
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(count()).toBe(16);
    });
    it('an existing part with the same key but different content is never overwritten or trusted', async () => {
      seed(10);
      await run(env(), { maxParts: 1 }).then(() => {});          // writes + prunes once to learn the key shape
      // reset the table and re-seed the same rowid range, with different content under the same key
      const d = migratedD1(); sqlite = d.sqlite; rawDb = d.db;
      const key = r2.keys('audit_events/parts/')[0];
      seed(10);
      sqlite.prepare("UPDATE audit_events SET action = 'tampered' WHERE id = 'old-3'").run();
      const before = r2.objects.get(key)!;
      r2.objects.delete(manifestKeyFor(CUTOFF));                  // pretend the manifest never landed
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(st.error).toMatch(/already exists and differs/);
      expect(r2.objects.get(key)).toBe(before);
      expect(count()).toBe(16);
    });
  });

  it('waits past the D1 overload window before retrying the archived IDs', async () => {
    seed(10, 2, 0);
    failDeletes = true;
    const waits: number[] = [];
    const result = await run(env(), { sleep: async (ms: number) => {
      waits.push(ms);
      if (ms > 10_000) failDeletes = false;
    } });
    expect(waits).toEqual([11_000]);
    expect(result).toMatchObject({ outcome: 'archived_and_pruned', rowsArchived: 10, rowsDeleted: 10 });
    expect(count()).toBe(2);
    expect(r2.keys(MANIFEST_PREFIX)).toHaveLength(1);
  });

  it('a crashed-then-repeated run produces ONE archive and deletes once', async () => {
    seed(10, 0, 0);
    failDeletes = true;                                          // parts + manifest land, the delete dies
    const crashed = await run();
    expect(crashed.outcome).toBe('failed');
    expect(crashed.stage).toBe('delete');
    expect(count()).toBe(10);                                    // nothing was deleted
    expect(r2.keys(MANIFEST_PREFIX)).toHaveLength(1);
    const partsBefore = r2.keys('audit_events/parts/');
    failDeletes = false;
    const again = await run(env(), { now: new Date(NOW.getTime() + 3_600_000) });
    expect(again).toMatchObject({ outcome: 'resumed_delete', rowsDeleted: 10 });
    expect(count()).toBe(0);
    expect(r2.keys('audit_events/parts/')).toEqual(partsBefore);  // no second copy
    expect(r2.keys(MANIFEST_PREFIX)).toHaveLength(1);
    const third = await run(env(), { now: new Date(NOW.getTime() + 7_200_000) });
    expect(third.outcome).toBe('nothing_to_archive');
    expect(r2.keys(MANIFEST_PREFIX)).toHaveLength(1);
  });

  it('a resume re-verifies from R2: a corrupted stored part stops the delete', async () => {
    seed(10, 5, 0);
    failDeletes = true; await run(); failDeletes = false;
    r2.corruptGet = (k) => k.startsWith('audit_events/parts/');
    const st = await run(env(), { now: new Date(NOW.getTime() + 3_600_000) });
    expect(st.outcome).toBe('failed');
    expect(st.stage).toBe('resume-verify');
    expect(count()).toBe(15);
  });

  it('honours the per-run cap and the next run continues', async () => {
    seed(25, 5, 0);
    const a = await run(env(), { maxParts: 2, partRows: 10 });
    expect(a).toMatchObject({ outcome: 'archived_and_pruned', rowsArchived: 20, partsWritten: 2, more: true });
    expect(count("timestamp < '" + CUTOFF + "'")).toBe(5);
    const b = await run(env(), { maxParts: 2, partRows: 10, now: new Date(NOW.getTime() + 3_600_000) });
    expect(b).toMatchObject({ outcome: 'archived_and_pruned', rowsArchived: 5, more: false });
    expect(count("timestamp < '" + CUTOFF + "'")).toBe(0);
    const keys = r2.keys(MANIFEST_PREFIX);
    expect(keys).toHaveLength(2);
    expect(parseManifest(keys[1]).previousManifest.key).toBe(keys[0]);
  });

  it('deletes in statements of at most 1,250 archived IDs', async () => {
    expect(DELETE_BATCH).toBe(1250);
    seed(DELETE_BATCH + 1);
    const stmts: string[] = [];
    const base = wrapDb(rawDb);
    const spy = { prepare: (sql: string) => { if (/^\s*DELETE/i.test(sql)) stmts.push(sql); return (base as any).prepare(sql); } } as unknown as D1Database;
    await run(env({ DB: spy }));
    expect(stmts).toHaveLength(2);
    expect(stmts.every((s) => /id IN \(SELECT value FROM json_each\(\?\)\)/.test(s) && !/rowid/.test(s))).toBe(true);
  });

  it('an estate with no bucket does not prune at all (and says so)', async () => {
    seed(10);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const st = await run(env({ AUDIT_ARCHIVE: undefined }));
    expect(st.outcome).toBe('disabled_no_bucket');
    expect(count()).toBe(16);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('no-archive-bucket'))).toBe(true);
  });

  describe('retention window', () => {
    it('default 30, minimum 7 enforced in code', () => {
      expect(AUDIT_RETENTION_DAYS_DEFAULT).toBe(30);
      expect(AUDIT_RETENTION_MIN_DAYS).toBe(7);
      expect(resolveRetentionDays(undefined)).toEqual({ ok: true, days: 30 });
      expect(resolveRetentionDays('7')).toEqual({ ok: true, days: 7 });
      expect(resolveRetentionDays('6').ok).toBe(false);
      expect(resolveRetentionDays('0').ok).toBe(false);
      expect(resolveRetentionDays('abc').ok).toBe(false);
      expect(cutoffFor(NOW, 30)).toBe(CUTOFF);
    });
    it('a window below the minimum is refused, loudly, and nothing is deleted', async () => {
      seed(10);
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const st = await run(env({ AUDIT_RETENTION_DAYS: '3' }));
      expect(st.outcome).toBe('config_invalid');
      expect(count()).toBe(16);
      expect(err).toHaveBeenCalled();
    });
    it('an estate can lengthen the window', async () => {
      seed(10);
      const st = await run(env({ AUDIT_RETENTION_DAYS: '60' }));
      expect(st.outcome).toBe('nothing_to_archive');            // every seeded row is younger than 60 days
      expect(count()).toBe(16);
    });
  });

  describe('size alarm', () => {
    it.each([
      [6_900_000_000, 'ok'], [7_100_000_000, 'warn'], [8_900_000_000, 'warn'], [9_100_000_000, 'error'],
    ])('%d bytes is %s', async (bytes, level) => {
      sizeAfter = bytes;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const st = await run();
      expect(st.size.level).toBe(level);
      expect(st.size.bytes).toBe(bytes);
      const sawWarn = warn.mock.calls.some((c) => String(c[0]).includes('size-alarm'));
      const sawErr = err.mock.calls.some((c) => String(c[0]).includes('size-alarm'));
      expect(sawWarn).toBe(level === 'warn');
      expect(sawErr).toBe(level === 'error');
    });
    it('the alarm runs for an estate with no bucket too', async () => {
      sizeAfter = 8_000_000_000;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await run(env({ AUDIT_ARCHIVE: undefined }));
      expect(warn.mock.calls.some((c) => String(c[0]).includes('size-alarm'))).toBe(true);
    });
    it('an unreadable size is said, not assumed fine', async () => {
      sizeAfter = undefined;
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const st = await run();
      expect(st.size.level).toBe('unreadable');
      expect(err.mock.calls.some((c) => String(c[0]).includes('size-unreadable'))).toBe(true);
    });
  });

  it('/health serves the stored summary: no D1 read, one R2 read per cache window, no secrets', async () => {
    seed(4); sizeAfter = 5_000_000_000;
    await run();
    const e = { DB: wrapDb(rawDb), AUDIT_ARCHIVE: r2 as unknown as R2Bucket };
    dbQueries = 0; r2.gets = 0;
    const t0 = NOW.getTime() + 60_000;
    const h = await retentionHealth(e, t0);
    await retentionHealth(e, t0 + 1000); await retentionHealth(e, t0 + 2000);
    expect(dbQueries).toBe(0);
    expect(r2.gets).toBe(1);
    expect(h).toMatchObject({ bucketBound: true, stale: false, size: { bytes: 5_000_000_000 }, lastRun: { outcome: 'archived_and_pruned', rowsArchived: 4, manifestKey: manifestKeyFor(CUTOFF) } });
    expect(JSON.stringify(h)).not.toMatch(/secret|token|key_id|password/i);
    expect(r2.objects.has(STATUS_KEY)).toBe(true);
    const none = await retentionHealth({ DB: wrapDb(rawDb) }, t0);
    expect(none).toMatchObject({ bucketBound: false, lastRun: null });
  });

  it('/health flags a job whose last finished run is older than 2 hours (a run killed before finish() leaves an old summary)', async () => {
    seed(4); await run();
    const e = { AUDIT_ARCHIVE: r2 as unknown as R2Bucket };
    expect((await retentionHealth(e, NOW.getTime() + HEALTH_STALE_MS - 60_000)).stale).toBe(false);
    resetHealthCache();
    const late = await retentionHealth(e, NOW.getTime() + HEALTH_STALE_MS + 60_000);
    expect(late.stale).toBe(true);
    expect(late.lastRunAgeMinutes).toBeGreaterThan(120);
    resetHealthCache();
    expect((await retentionHealth({ AUDIT_ARCHIVE: new FakeR2() as unknown as R2Bucket }, NOW.getTime())).stale).toBe(true); // never ran
  });

  it('the production lock rule is honoured: no run ever overwrites an archive key', async () => {
    seed(10); await run();
    seed(5, 0, 0);                                                 // same-minute rerun
    const st = await run();
    expect(['nothing_to_archive', 'deferred', 'archived_and_pruned']).toContain(st.outcome);
    expect(st.outcome).not.toBe('failed');
  });

  describe('B1 — delete by archived row ids, never by rowid range', () => {
    const insertAt = (rowid: number, id: string, ts: string) => sqlite.prepare("INSERT INTO audit_events (rowid, id, timestamp, action, outcome) VALUES (?, ?, ?, 'a.b', 'success')").run(rowid, id, ts);
    it('a new row whose rowid lands inside an archived range survives a resume (old-timestamped, and at/after the cutoff)', async () => {
      seed(3, 0, 0);                                            // rowids 1..3
      failDeletes = true; await run(); failDeletes = false;      // archived, delete died: ids are still in the table
      sqlite.prepare("DELETE FROM audit_events WHERE id = 'old-0-1'").run();   // a part of the batch went before the crash
      insertAt(2, 'reused-backdated', '2026-10-01T00:00:00.000Z');            // rowid 2 is inside the archived range, timestamp < cutoff
      insertAt(9, 'reused-late', '2026-11-20T00:00:00.000Z');
      insertAt(10, 'reused-at-cutoff', CUTOFF);
      const st = await run(env(), { now: new Date(NOW.getTime() + 10_000) });
      expect(['resumed_delete', 'archived_and_pruned', 'deferred']).toContain(st.outcome);   // the resume ran; the back-dated row is archived by a later manifest (a same-minute one defers)
      expect(count("id LIKE 'old-%'")).toBe(0);                  // exactly the archived ids are gone
      expect(count("id IN ('reused-late','reused-at-cutoff')")).toBe(2);
      expect(count("id = 'reused-backdated'")).toBe(1);          // the resume did not take it (a same-minute manifest defers its archive)
      // the SAFETY PROPERTY: the back-dated row is gone only if it is in an archived part
      if (count("id = 'reused-backdated'") === 0) expect(await archivedIds()).toContain('reused-backdated');
    });
    it('the resume with rowid reuse after the table EMPTIED (reviewer scenario): the back-dated row is archived by the NEXT run, not lost by the resume', async () => {
      seed(3, 0, 0);
      await run();                                              // archives + prunes rowids 1..3
      insertAt(2, 'backdated-1', '2026-10-01T00:00:00.000Z');
      const st2 = await run(env(), { now: new Date(NOW.getTime() + 3_600_000) });
      const inArchive = await archivedIds();
      // safety property: a row is gone only if it is in an archived part
      if (count("id = 'backdated-1'") === 0) expect(inArchive).toContain('backdated-1');
      expect(['archived_and_pruned', 'nothing_to_archive']).toContain(st2.outcome);
    });
    it('a row at or after the cutoff whose rowid is inside an archived range survives the delete', async () => {
      seed(3, 0, 0);
      failDeletes = true; await run(); failDeletes = false;
      sqlite.prepare("DELETE FROM audit_events WHERE id = 'old-0-1'").run();
      insertAt(2, 'inside-range-fresh', '2026-11-25T00:00:00.000Z');
      insertAt(4, 'inside-range-at-cutoff', CUTOFF);
      await run(env(), { now: new Date(NOW.getTime() + 10_000) });
      expect(count("id IN ('inside-range-fresh','inside-range-at-cutoff')")).toBe(2);
    });
    it('a row of the archived set that vanished before the delete stops the run loudly (the count guard)', async () => {
      seed(10, 0, 0);
      beforeDelete = () => { sqlite.prepare("DELETE FROM audit_events WHERE id = 'old-0-4'").run(); };
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(st.error).toMatch(/deleted 9 rows but 10 were counted/);   // the statement's change count must equal the counted matches
    });
    it('an archived row that vanished between verify and delete is caught by the expect-all count, before any statement', async () => {
      seed(10, 0, 0);
      r2.beforeManifestPut = async () => { sqlite.prepare("DELETE FROM audit_events WHERE id = 'old-0-4'").run(); };
      const st = await run();
      expect(st.outcome).toBe('failed');
      expect(st.error).toMatch(/9 of 10 archived rows are in the table \(expected all\)/);
      expect(count("id LIKE 'old-%'")).toBe(9);                 // nothing was deleted
    });
  });

  describe('B2 — one chain, even with overlapping invocations', () => {
    it('an overlap at a different minute: one manifest, one chain, the loser deletes nothing', async () => {
      seed(20, 0, 0);
      let b: Awaited<ReturnType<typeof run>> | undefined;
      r2.beforeManifestPut = async () => { b = await run(env(), { now: new Date(NOW.getTime() + 180_000), partRows: 5 }); };
      const a = await run(env(), { partRows: 5 });
      expect(a.outcome).toBe('archived_and_pruned');
      expect(b!.outcome).toBe('deferred');
      expect(b!.rowsDeleted).toBe(0);
      const keys = r2.keys(MANIFEST_PREFIX);
      expect(keys).toEqual([manifestKeyFor(CUTOFF)]);
      expect(parseManifest(keys[0]!).previousManifest).toBeNull();
      expect(r2.keys(CLAIM_PREFIX)).toHaveLength(1);
    });
    it('a second manifest links to the first and takes its own slot (claims are per predecessor)', async () => {
      seed(3, 5, 0); await run();
      sqlite.prepare("UPDATE audit_events SET timestamp = '2026-11-03T12:30:00.000Z' WHERE id = 'new-0-0'").run();
      await run(env(), { now: new Date(NOW.getTime() + 3_600_000) });
      expect(r2.keys(MANIFEST_PREFIX)).toHaveLength(2);
      expect(r2.keys(CLAIM_PREFIX)).toHaveLength(2);
    });
    it('a fresh claim held by another run defers; a stale claim whose manifest never landed is skipped to the next slot', async () => {
      seed(5, 0, 0);
      const slot = `${CLAIM_PREFIX}next-of-genesis.json`;
      await r2.put(slot, JSON.stringify({ at: NOW.toISOString(), manifestKey: 'audit_events/manifests/cutoff-2099-01-01T00-00-00.000Z.json', previousSha256: null }));
      const held = await run();
      expect(held.outcome).toBe('deferred');
      expect(count()).toBe(5);
      const later = await run(env(), { now: new Date(NOW.getTime() + CLAIM_STALE_MS + 60_000) });
      expect(later.outcome).toBe('archived_and_pruned');
      expect(r2.keys(CLAIM_PREFIX)).toContain(`${CLAIM_PREFIX}next-of-genesis.2.json`);
      expect(count()).toBe(0);
    });
    it('REGRESSION (faithnet 2026-12-04): on a locked bucket a create-only put over a held slot THROWS 10069 (not null); a held claim is read, and a stale one is skipped', async () => {
      seed(5, 0, 0);
      await r2.put(`${CLAIM_PREFIX}next-of-genesis.json`, JSON.stringify({ at: NOW.toISOString(), manifestKey: 'audit_events/manifests/cutoff-2099-01-01T00-00-00.000Z.json', previousSha256: null }));
      await expect(r2.put(`${CLAIM_PREFIX}next-of-genesis.json`, 'x', { onlyIf: { etagDoesNotMatch: '*' } })).rejects.toThrow(/10069/);   // what production does
      const held = await run();
      expect(held.outcome).toBe('deferred');          // fresh claim: defers, does not fail
      expect(held.error).not.toMatch(/10069/);
      const later = await run(env(), { now: new Date(NOW.getTime() + CLAIM_STALE_MS + 60_000) });
      expect(later.outcome).toBe('archived_and_pruned');   // an hour later the dead claim is skipped to slot .2
      expect(count()).toBe(0);
    });
    it('a claim whose manifest landed means the slot is taken', async () => {
      seed(5, 0, 0);
      const mk = manifestKeyFor('2026-11-03T11-00-00.000Z'.replace(/-(\d\d)-(\d\d)\./, ':$1:$2.'));
      await r2.put(mk, JSON.stringify({ format: ARCHIVE_FORMAT, cutoff: { iso: '2026-11-03T11:00:00.000Z' }, firstRowid: 0, lastRowid: 0, totalRows: 0, parts: [], previousManifest: null }));
      const headSha = await sha256Hex(r2.objects.get(mk)!);
      await r2.put(`${CLAIM_PREFIX}next-of-${headSha}.json`, JSON.stringify({ at: new Date(0).toISOString(), manifestKey: mk, previousSha256: headSha }));
      const st = await run();
      expect(st.outcome).toBe('deferred');
      expect(st.error).toMatch(/already taken/);
      expect(count()).toBe(5);
    });
  });

  it('lists manifests across pages: the head is the last of several truncated pages', async () => {
    seed(2, 0, 0); await run();
    seed(2, 0, 0); sqlite.prepare("UPDATE audit_events SET timestamp = '2026-11-03T12:30:00.000Z' WHERE id LIKE 'old-1-%'").run();
    await run(env(), { now: new Date(NOW.getTime() + 3_600_000) });
    seed(2, 0, 0); sqlite.prepare("UPDATE audit_events SET timestamp = '2026-11-03T13:30:00.000Z' WHERE id LIKE 'old-2-%'").run();
    r2.pageSize = 1; r2.listCalls = 0;
    const st = await run(env(), { now: new Date(NOW.getTime() + 2 * 3_600_000) });
    expect(st.outcome).toBe('archived_and_pruned');
    expect(r2.listCalls).toBeGreaterThanOrEqual(3);
    const keys = r2.keys(MANIFEST_PREFIX);
    expect(keys).toHaveLength(3);
    expect(parseManifest(keys[2]!).previousManifest.key).toBe(keys[1]);   // linked to the true head, not page one
  });

  it('raising retentionDays below the chain head refuses (documented): the out-of-order guard fires and nothing is deleted', async () => {
    seed(3, 0, 0); await run();
    seed(3, 0, 0);                                                   // old rows again, but a 60-day window puts the cutoff BEFORE the head's
    const st = await run(env({ AUDIT_RETENTION_DAYS: '40' }), { now: NOW });
    // 40 days: cutoff is earlier than the head's, rows are younger than it => nothing to archive (no refusal needed)
    expect(['nothing_to_archive', 'failed']).toContain(st.outcome);
    sqlite.prepare("UPDATE audit_events SET timestamp = '2026-09-01T00:00:00.000Z' WHERE id LIKE 'old-1-%'").run();
    const st2 = await run(env({ AUDIT_RETENTION_DAYS: '40' }), { now: NOW });
    expect(st2.outcome).toBe('failed');
    expect(st2.error).toMatch(/out of order/);
    expect(count("id LIKE 'old-1-%'")).toBe(3);
  });
});
