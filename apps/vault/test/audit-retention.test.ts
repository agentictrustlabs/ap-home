// Audit retention (2026-12-03): archive → read back → hash-linked manifest → bounded delete. Real SQL on node:sqlite
// (the repo's D1 fake), an in-memory R2 that enforces the production bucket's lock rule (no overwrite under audit_events/).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { migratedD1, d1Available } from './support/d1.js';
import {
  runAuditRetention, retentionHealth, sha256Hex, gzipBytes, gunzipBytes, cutoffFor, manifestKeyFor, resolveRetentionDays,
  AUDIT_RETENTION_DAYS_DEFAULT, AUDIT_RETENTION_MIN_DAYS, DELETE_BATCH, STATUS_KEY, MANIFEST_PREFIX, ARCHIVE_FORMAT,
} from '../src/audit-retention.js';

const NOW = new Date('2026-12-03T12:00:30.000Z');
const CUTOFF = '2026-11-03T12:00:00.000Z';
const noSleep = async () => {};

class FakeR2 {
  objects = new Map<string, Uint8Array>();
  puts: string[] = [];
  failPut = false;
  /** the object is "stored" but reads back wrong */
  corruptGet: ((key: string) => boolean) | null = null;
  /** put reports success and stores nothing */
  dropPut = false;
  unreachable = false;
  async put(key: string, value: string | Uint8Array) {
    if (this.unreachable || this.failPut) throw new Error('R2 put failed (simulated)');
    // The production lock rule: objects under audit_events/ can be added, never overwritten.
    if (key.startsWith('audit_events/') && this.objects.has(key)) throw new Error('409 Conflict: object is locked');
    this.puts.push(key);
    if (this.dropPut) return {};
    this.objects.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value));
    return {};
  }
  async head(key: string) { if (this.unreachable) throw new Error('R2 unreachable'); return this.objects.has(key) ? { key } : null; }
  async get(key: string) {
    if (this.unreachable) throw new Error('R2 unreachable');
    const b = this.objects.get(key);
    if (!b) return null;
    const out = this.corruptGet?.(key) ? Uint8Array.from(b, (x, i) => (i === 40 ? x ^ 0xff : x)) : b;
    return { arrayBuffer: async () => out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength), text: async () => new TextDecoder().decode(out) };
  }
  async list(o: { prefix?: string; cursor?: string; limit?: number }) {
    if (this.unreachable) throw new Error('R2 unreachable');
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(o.prefix ?? '')).sort();
    return { objects: keys.map((key) => ({ key })), truncated: false };
  }
  keys(prefix: string) { return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}

let sqlite: ReturnType<typeof migratedD1>['sqlite'];
let rawDb: D1Database;
let sizeAfter: number | undefined;
let failDeletes = false;
let r2: FakeR2;

/** D1 over the fake: reports `size_after` on every run() and can refuse DELETEs. */
function wrapDb(db: D1Database): D1Database {
  return {
    prepare(sql: string) {
      const inner = (db as any).prepare(sql);
      const w: any = {
        bind(...a: unknown[]) { inner.bind(...a); return w; },
        async run() {
          if (failDeletes && /^\s*DELETE/i.test(sql)) throw new Error('D1 DB is overloaded (simulated)');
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
const parseManifest = (key: string) => JSON.parse(new TextDecoder().decode(r2.objects.get(key)!));

beforeEach(() => {
  const d = migratedD1(); sqlite = d.sqlite; rawDb = d.db; tag = 0;
  sizeAfter = 1_000_000; failDeletes = false; r2 = new FakeR2();
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe.skipIf(!d1Available)('audit retention', () => {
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

  it('deletes in statements of at most 2,500 rows', async () => {
    expect(DELETE_BATCH).toBe(2500);
    seed(6);
    const stmts: string[] = [];
    const base = wrapDb(rawDb);
    const spy = { prepare: (sql: string) => { if (/^\s*DELETE/i.test(sql)) stmts.push(sql); return (base as any).prepare(sql); } } as unknown as D1Database;
    await run(env({ DB: spy }));
    expect(stmts.length).toBeGreaterThan(0);
    expect(stmts.every((s) => /LIMIT \?\)$/.test(s) && /rowid BETWEEN \? AND \?/.test(s) && /timestamp < \?/.test(s))).toBe(true);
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

  it('/health data: size + last run, no secrets', async () => {
    seed(4); sizeAfter = 5_000_000_000;
    await run();
    const h = await retentionHealth({ DB: wrapDb(rawDb), AUDIT_ARCHIVE: r2 as unknown as R2Bucket });
    expect(h).toMatchObject({ bucketBound: true, size: { bytes: 5_000_000_000, level: 'ok' }, lastRun: { outcome: 'archived_and_pruned', rowsArchived: 4, manifestKey: manifestKeyFor(CUTOFF) } });
    expect(JSON.stringify(h)).not.toMatch(/secret|token|key_id|password/i);
    expect(r2.objects.has(STATUS_KEY)).toBe(true);
    const none = await retentionHealth({ DB: wrapDb(rawDb) });
    expect(none).toMatchObject({ bucketBound: false, lastRun: null });
  });

  it('the production lock rule is honoured: no run ever overwrites an archive key', async () => {
    seed(10); await run();
    seed(5, 0, 0);                                                 // same-minute rerun
    const st = await run();
    expect(['nothing_to_archive', 'deferred', 'archived_and_pruned']).toContain(st.outcome);
    expect(st.outcome).not.toBe('failed');
  });
});
