// AUDIT RETENTION — archive, verify, then prune an `audit_events` table (2026-12-03 incident: faithnet's vault D1 reached
// the 10 GB per-database cap on 9.6M append-only audit rows; the audit sink fails hard, so every vault operation was denied).
// ONE implementation for both Workers that keep an audit table: the vault (`apps/vault/src/audit-retention.ts`) and the
// agent runtime (`apps/agent-runtime/src/audit-chain.ts`). Each passes its own `RetentionTable` — archive format, columns,
// log prefix — and its own bucket, so their manifests can never be confused and their chains never mix.
// Specification: the "lasting retention job" section of the 2026-12-03 audit-archive report; format and key layout are
// the manual archive's (`audit_events/manifests/cutoff-2026-11-03T22-15-00.000Z.json` is the head of the vault's chain).
//
// THE ORDER IS THE SAFETY, and it is one mechanism with no fallback:
//   1. resume  — if the newest manifest's rows are still partly in the table (a run died after writing, before
//                deleting), re-verify that manifest's parts FROM R2 and finish its delete. Never write a second copy.
//   2. archive — rows with `timestamp < cutoff`, in rowid order, parts of <= PART_MAX_ROWS rows, gzip NDJSON, put.
//   3. verify  — every part is read BACK from R2: stored sha256, uncompressed sha256 and row count must match; a table
//                whose rows are hash-chained (the runtime's) also has the archived rows' chain verified, joined to the
//                previous manifest and to the first row that stays.
//   4. manifest— written (never overwritten; the bucket's lock rule forbids it), read back, its sha256 recorded.
//   5. delete  — ONLY the archived row IDS of the verified parts, DELETE_BATCH ids per statement.
// R2 unreachable, a digest or count mismatch, a broken chain, a missing binding: nothing is deleted and the failure is loud.
// This file touches no table but `audit_events`, and never DROP / TRUNCATE / VACUUM.

/** The one named retention window. An estate overrides it through its declaration (`auditArchive.retentionDays` →
 *  `AUDIT_RETENTION_DAYS`); a value below the minimum is REFUSED (loudly), never clamped. */
export const AUDIT_RETENTION_DAYS_DEFAULT = 30;
export const AUDIT_RETENTION_MIN_DAYS = 7;
/** Rows per part. The manual archive used 100,000-rowid parts (~55 MB uncompressed) from a workstation; a Worker has
 *  128 MB, so a part is at most one 25,000-row page (~14 MB) AND at most 100,000 rowids wide. Same key layout and fields. */
export const PART_MAX_ROWS = 25_000;
export const PART_MAX_ROWID_SPAN = 100_000;
/** Bound each indexed delete. Faithnet hit the ten-second D1 workload limit at 2,500 rows. */
export const DELETE_BATCH = 1_250;
/** Parts per invocation (and so ~200,000 rows): Workers CPU and subrequest limits. The job is resumable; the next
 *  scheduled run continues. A part costs ~1 select + put + get + 20 counted deletes. */
export const MAX_PARTS_PER_RUN = 8;
/** D1's per-database ceiling (paid plan maximum). */
export const D1_CAP_BYTES = 10_000_000_000;
export const SIZE_WARN_RATIO = 0.7;
export const SIZE_ERROR_RATIO = 0.9;

export const MANIFEST_PREFIX = 'audit_events/manifests/';
export const PARTS_PREFIX = 'audit_events/parts/';
/** OUTSIDE the locked `audit_events/` prefix on purpose: the status is overwritten every run, the archive never is. */
export const STATUS_KEY = 'retention-status/last-run.json';
const MANIFEST_KEY_RE = /^audit_events\/manifests\/cutoff-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.json$/;

/** The columns both Workers' `audit_events` tables share, in the order the manual archive wrote them (rowid first). */
export const BASE_AUDIT_COLUMNS = ['rowid', 'id', 'timestamp', 'action', 'outcome', 'correlation_id', 'actor_type', 'actor_id', 'subject_type', 'subject_id', 'reason', 'audience', 'chain_id', 'digest', 'context_json', 'inserted_at'] as const;

// ── the storage the job needs (structural: no Worker type package is needed to read this file) ─────────────
export interface RetentionStatement {
  bind(...values: unknown[]): RetentionStatement;
  run(): Promise<{ meta?: { changes?: number; size_after?: number } } & Record<string, unknown>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
}
export interface RetentionDb { prepare(sql: string): RetentionStatement }
export interface RetentionObject { arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }
export interface RetentionBucket {
  put(key: string, value: string | Uint8Array, opts?: { onlyIf?: { etagDoesNotMatch?: string }; httpMetadata?: { contentType?: string } }): Promise<unknown | null>;
  get(key: string): Promise<RetentionObject | null>;
  head(key: string): Promise<unknown | null>;
  list(opts: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
}

/** What a hash-chained table proves before any row of it is deleted (the runtime's; the vault's table is not chained).
 *  `rows` are the archived rows in rowid order (every column of `columns`); `previous` is the previous manifest's
 *  `chainJoin`. Returns the join record written into the manifest, or THROWS — then nothing is deleted. */
export type ChainJoinVerifier = (input: { rows: Record<string, unknown>[]; previous: Record<string, unknown> | null; db: RetentionDb }) => Promise<Record<string, unknown>>;

/** One Worker's audit table and archive: everything that differs between the vault and the runtime. */
export interface RetentionTable {
  /** `format` of every manifest; a manifest of another format is refused (so a misbound bucket cannot mix chains). */
  format: string;
  /** Prefix of every log event, e.g. `vault.audit-retention`. */
  logPrefix: string;
  /** The archived columns, in the order each NDJSON object carries them, `rowid` first. */
  columns: readonly string[];
  /** The Worker's binding name for the database, named in the manifest. */
  databaseBinding: string;
  /** The source file of the job, named in the manifest. */
  job: string;
  /** An extra predicate on the archive selection, e.g. "never the chain's newest row". Plain SQL, no parameters. */
  selectionSql?: string;
  /** For a hash-chained table: see {@link ChainJoinVerifier}. Absent ⇒ the manifest says the table has no chain. */
  chain?: ChainJoinVerifier;
  /** Writes the job's own audit rows (`<prefix>.run`, `.storage.alarm`). Best effort: it must not throw. */
  emitAudit?: (event: { action: string; outcome: 'success' | 'denied' | 'error'; reason: string; context: Record<string, string | number | boolean | null> }) => Promise<void>;
}

export interface RetentionInput {
  db: RetentionDb;
  /** The estate's archive bucket. Absent ⇒ the job does not prune (and says so every run). */
  bucket?: RetentionBucket;
  /** The raw `AUDIT_RETENTION_DAYS` setting; absent ⇒ the default. */
  retentionDays?: string;
  /** The estate id, named in the manifest. */
  estate?: string | null;
}

export type RetentionOutcome =
  | 'archived_and_pruned' | 'resumed_delete' | 'nothing_to_archive'
  | 'disabled_no_bucket' | 'config_invalid' | 'deferred' | 'failed';

export interface SizeReading { bytes: number | null; percent: number | null; level: 'ok' | 'warn' | 'error' | 'unreadable' }

export interface RetentionStatus {
  at: string;
  outcome: RetentionOutcome;
  stage: string | null;
  retentionDays: number | null;
  cutoff: string | null;
  rowsArchived: number;
  rowsDeleted: number;
  partsWritten: number;
  /** True when old rows remain beyond this run's cap — the next run continues. */
  more: boolean;
  manifestKey: string | null;
  size: SizeReading;
  sizeAfter: SizeReading | null;
  error: string | null;
}

export interface RetentionOptions {
  now?: Date;
  maxParts?: number;
  /** Test seam: rows per part (default PART_MAX_ROWS). */
  partRows?: number;
  /** Test seam: a wait between retries of a D1 statement during pruning. */
  sleep?: (ms: number) => Promise<void>;
}

// ── logging ─────────────────────────────────────────────────────────────────────────────────────────────────
type Level = 'info' | 'warn' | 'error';
function logger(prefix: string) {
  return (level: Level, event: string, fields: Record<string, unknown> = {}): void => {
    const line = JSON.stringify({ level, event: `${prefix}.${event}`, ...fields });
    (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
  };
}

// ── bytes ───────────────────────────────────────────────────────────────────────────────────────────────────
const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (bytes: Uint8Array): Promise<string> => hex(await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer));
const pipe = async (bytes: Uint8Array, t: CompressionStream | DecompressionStream): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(t as unknown as TransformStream<Uint8Array, Uint8Array>)).arrayBuffer());
export const gzipBytes = (b: Uint8Array): Promise<Uint8Array> => pipe(b, new CompressionStream('gzip'));
export const gunzipBytes = (b: Uint8Array): Promise<Uint8Array> => pipe(b, new DecompressionStream('gzip'));
const pad10 = (n: number): string => String(n).padStart(10, '0');
const countLines = (b: Uint8Array): number => { let n = 0; for (let i = 0; i < b.length; i++) if (b[i] === 10) n++; return n; };

// ── the retention window ────────────────────────────────────────────────────────────────────────────────────
export function resolveRetentionDays(raw: string | undefined): { ok: true; days: number } | { ok: false; reason: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true, days: AUDIT_RETENTION_DAYS_DEFAULT };
  const n = Number(raw);
  if (!Number.isInteger(n)) return { ok: false, reason: `AUDIT_RETENTION_DAYS=${JSON.stringify(raw)} is not a whole number of days` };
  if (n < AUDIT_RETENTION_MIN_DAYS) return { ok: false, reason: `AUDIT_RETENTION_DAYS=${n} is below the ${AUDIT_RETENTION_MIN_DAYS}-day minimum — refused, not clamped` };
  return { ok: true, days: n };
}

/** now − retention, truncated to the minute (so a cutoff is a stable, nameable instant). */
export function cutoffFor(now: Date, days: number): string {
  const ms = Math.floor((now.getTime() - days * 86_400_000) / 60_000) * 60_000;
  return new Date(ms).toISOString();
}
export const manifestKeyFor = (cutoffIso: string): string => `${MANIFEST_PREFIX}cutoff-${cutoffIso.replace(/:/g, '-')}.json`;

// ── database size ───────────────────────────────────────────────────────────────────────────────────────────
/** The database size in bytes, from the D1 result meta `size_after` of a trivial read. That is the figure D1 documents
 *  and the 2026-12-03 incident work read (`PRAGMA page_count` is not in D1's supported PRAGMA set). Unreadable is SAID. */
export async function readDatabaseSize(db: RetentionDb): Promise<SizeReading> {
  try {
    const r = await db.prepare('SELECT 1').run();
    const bytes = r?.meta?.size_after;
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return { bytes: null, percent: null, level: 'unreadable' };
    const ratio = bytes / D1_CAP_BYTES;
    return { bytes, percent: Math.round(ratio * 1000) / 10, level: ratio > SIZE_ERROR_RATIO ? 'error' : ratio > SIZE_WARN_RATIO ? 'warn' : 'ok' };
  } catch {
    return { bytes: null, percent: null, level: 'unreadable' };
  }
}

// ── manifest chain ──────────────────────────────────────────────────────────────────────────────────────────
interface PartRecord {
  key: string; firstRowid: number; lastRowid: number; rowCount: number; firstTimestamp: string; lastTimestamp: string;
  uncompressedBytes: number; sha256Uncompressed: string; storedBytes: number; sha256Stored: string;
}
interface Manifest {
  format: string; cutoff: { iso: string; [k: string]: unknown }; totalRows: number; firstRowid: number; lastRowid: number;
  previousManifest: { key: string; sha256: string } | null; parts: PartRecord[]; chainJoin?: Record<string, unknown>; [k: string]: unknown;
}

async function listManifestKeys(bucket: RetentionBucket): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: MANIFEST_PREFIX, ...(cursor ? { cursor } : {}), limit: 1000 });
    for (const o of page.objects) if (MANIFEST_KEY_RE.test(o.key)) keys.push(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys.sort();
}

async function readObject(bucket: RetentionBucket, key: string): Promise<Uint8Array> {
  const o = await bucket.get(key);
  if (!o) throw new Error(`R2 object ${key} is not readable`);
  return new Uint8Array(await o.arrayBuffer());
}

async function loadManifest(bucket: RetentionBucket, key: string, format: string): Promise<{ manifest: Manifest; sha256: string }> {
  const bytes = await readObject(bucket, key);
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
  if (manifest.format !== format || !Array.isArray(manifest.parts)) throw new Error(`${key} is not a ${format} manifest`);
  return { manifest, sha256: await sha256Hex(bytes) };
}

/** READ BACK a part from R2 and prove it is what the manifest says it is. Throws on any difference. Returns the archived
 *  rows (as stored) and their row IDS — the delete is by these ids, never by a rowid range. */
async function verifyPartInR2(bucket: RetentionBucket, p: PartRecord): Promise<{ ids: string[]; rows: Record<string, unknown>[] }> {
  const stored = await readObject(bucket, p.key);
  if (stored.length !== p.storedBytes) throw new Error(`part ${p.key}: stored size ${stored.length} != ${p.storedBytes}`);
  if ((await sha256Hex(stored)) !== p.sha256Stored) throw new Error(`part ${p.key}: stored sha256 mismatch`);
  const plain = await gunzipBytes(stored);
  if (plain.length !== p.uncompressedBytes) throw new Error(`part ${p.key}: uncompressed size ${plain.length} != ${p.uncompressedBytes}`);
  if ((await sha256Hex(plain)) !== p.sha256Uncompressed) throw new Error(`part ${p.key}: uncompressed sha256 mismatch`);
  if (countLines(plain) !== p.rowCount) throw new Error(`part ${p.key}: ${countLines(plain)} rows != ${p.rowCount}`);
  const rows = new TextDecoder().decode(plain).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const ids = rows.map((r) => String(r.id));
  if (ids.length !== p.rowCount || new Set(ids).size !== ids.length) throw new Error(`part ${p.key}: ids are missing or repeated`);
  return { ids, rows };
}

// ── delete (BY THE ARCHIVED ROW IDS of a verified part) ─────────────────────────────────────────────────────
// B1 (review 2026-12-03): `audit_events` is a plain rowid table, so once it empties, rowids restart and a NEW row can land
// inside an already-archived manifest's rowid range (even with an old, caller-supplied timestamp). A range predicate would
// delete it unarchived. The delete is therefore by the `id` primary keys read from the verified part: deleted ⊆ archived
// holds by construction. A row that is in the range but not in the part survives.
const MAX_RESUME_PART_BYTES = 40_000_000; // a Worker has 128 MB: a larger part (the 100k-rowid manual ones) is finished by an operator
const ID_MATCH = 'id IN (SELECT value FROM json_each(?))';

// D1 rejects requests when the database has exhausted its rolling ten-second work window.
async function retryPruneQuery<T>(readOrWrite: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readOrWrite();
    } catch (e) {
      if (attempt >= 3 || !/D1(?:_ERROR: D1)? DB is overloaded/i.test(String(e))) throw e;
      await sleep(11_000 * attempt);
    }
  }
}

async function countIds(db: RetentionDb, ids: string[], sleep: (ms: number) => Promise<void>): Promise<number> {
  const json = JSON.stringify(ids);
  const row = await retryPruneQuery(() => db.prepare(`SELECT count(*) AS n FROM audit_events WHERE ${ID_MATCH}`).bind(json).first<{ n: number }>(), sleep);
  return Number(row?.n ?? 0);
}

/** Delete one part's archived rows, DELETE_BATCH ids per statement. Before each statement the rows it will delete are
 *  counted and compared with what it did delete; `expectAll` (a fresh archive, nothing deleted yet) also requires every
 *  archived id to be present. Any difference stops the run loudly. */
async function deleteArchivedIds(db: RetentionDb, p: PartRecord, ids: string[], expectAll: boolean, sleep: (ms: number) => Promise<void>): Promise<number> {
  let deleted = 0, matchedTotal = 0;
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    const chunk = ids.slice(i, i + DELETE_BATCH);
    const json = JSON.stringify(chunk);
    const matches = await countIds(db, chunk, sleep);
    if (matches > chunk.length) throw new Error(`part ${p.key}: ${matches} rows match ${chunk.length} archived ids`);
    if (expectAll && matches !== chunk.length) throw new Error(`part ${p.key}: ${matches} of ${chunk.length} archived rows are in the table (expected all) — refusing to delete`);
    const r = await retryPruneQuery(() => db.prepare(`DELETE FROM audit_events WHERE ${ID_MATCH}`).bind(json).run(), sleep);
    const n = Number(r.meta?.changes ?? 0);
    if (n !== matches) throw new Error(`part ${p.key}: the statement deleted ${n} rows but ${matches} were counted — stopping`);
    deleted += n; matchedTotal += matches;
  }
  if (expectAll && matchedTotal !== p.rowCount) throw new Error(`part ${p.key}: deleted ${matchedTotal} rows but the part holds ${p.rowCount}`);
  return deleted;
}

async function deleteManifestRows(db: RetentionDb, m: Manifest, idsByKey: Map<string, string[]>, expectAll: boolean, sleep: (ms: number) => Promise<void>): Promise<number> {
  let deleted = 0;
  for (const p of m.parts) {
    const ids = idsByKey.get(p.key);
    if (ids) deleted += await deleteArchivedIds(db, p, ids, expectAll, sleep);
  }
  return deleted;
}

/** A run that died between write and delete: which of the head manifest's parts still have archived rows in the table?
 *  Cheap pre-filter by rowid range (no rows in the range ⇒ nothing of it remains); a part with rows in its range is read
 *  back from R2, verified, and its archived IDS are counted. Only parts with archived rows still present are returned. */
async function loadPendingParts(bucket: RetentionBucket, db: RetentionDb, m: Manifest, sleep: (ms: number) => Promise<void>): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const p of m.parts) {
    const inRange = await retryPruneQuery(() => db.prepare('SELECT 1 FROM audit_events WHERE rowid BETWEEN ? AND ? LIMIT 1').bind(p.firstRowid, p.lastRowid).first(), sleep);
    if (!inRange) continue;
    if (p.uncompressedBytes > MAX_RESUME_PART_BYTES) throw new Error(`part ${p.key}: ${p.uncompressedBytes} bytes is too large to verify inside a Worker; finish its delete by hand`);
    const { ids } = await verifyPartInR2(bucket, p);
    let present = 0;
    for (let i = 0; i < ids.length; i += DELETE_BATCH) present += await countIds(db, ids.slice(i, i + DELETE_BATCH), sleep);
    if (present > 0) out.set(p.key, ids);
  }
  return out;
}

// ── the chain slot claim ────────────────────────────────────────────────────────────────────────────────────
export const CLAIM_PREFIX = 'audit_events/chain/';
export const CLAIM_STALE_MS = 30 * 60_000;
async function claimChainSlot(bucket: RetentionBucket, prevSha: string | null, mKey: string, now: Date): Promise<{ ok: true; claimKey: string } | { ok: false; reason: string }> {
  const base = `${CLAIM_PREFIX}next-of-${prevSha ?? 'genesis'}`;
  for (let n = 1; n <= 20; n++) {
    const key = n === 1 ? `${base}.json` : `${base}.${n}.json`;
    const body = JSON.stringify({ at: now.toISOString(), manifestKey: mKey, previousSha256: prevSha });
    // Look first: on a bucket with the lock rule, a put over an existing key under audit_events/ is refused with error 10069
    // before the create-only precondition is read (it does NOT answer null; the first faithnet run left a claim and every
    // later run died here). So an existing slot is read, never put over; a put that races and loses is read the same way.
    let taken = !!(await bucket.head(key));
    if (!taken) {
      try {
        const put = await bucket.put(key, body, { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json' } });
        if (put) return { ok: true, claimKey: key };
        taken = true;
      } catch (e) {
        if (!/locked by the bucket policy|\(10069\)/.test(String(e instanceof Error ? e.message : e))) throw e;
        taken = true;
      }
    }
    // The slot is taken. Done (its manifest landed) or in flight (fresh) ⇒ defer; stale and never landed ⇒ the next slot.
    let held: { at?: string; manifestKey?: string } | null = null;
    try { const o = await bucket.get(key); held = o ? (JSON.parse(await o.text()) as { at?: string; manifestKey?: string }) : null; } catch { held = null; }
    if (!held || typeof held.at !== 'string' || typeof held.manifestKey !== 'string') return { ok: false, reason: `chain slot ${key} is held and its claim is unreadable` };
    if (await bucket.head(held.manifestKey)) return { ok: false, reason: `chain slot ${key} is already taken by ${held.manifestKey}` };
    if (now.getTime() - Date.parse(held.at) < CLAIM_STALE_MS) return { ok: false, reason: `another run holds chain slot ${key}` };
  }
  return { ok: false, reason: 'twenty stale chain-slot claims in a row — an operator must look' };
}

// ── archive one run ─────────────────────────────────────────────────────────────────────────────────────────
async function archiveParts(t: RetentionTable, db: RetentionDb, bucket: RetentionBucket, cutoff: string, now: Date, maxParts: number, partRows: number): Promise<{ parts: PartRecord[]; perDay: Record<string, number>; more: boolean }> {
  const runDate = now.toISOString().slice(0, 10);
  const parts: PartRecord[] = [];
  const perDay: Record<string, number> = {};
  const extra = t.selectionSql ? ` AND (${t.selectionSql})` : '';
  const selectList = t.columns.map((c) => (c === 'rowid' ? 'rowid AS rowid' : c)).join(', ');
  let more = false;
  while (true) {
    // The rows this run already archived are not deleted yet, so the next part starts past them, by rowid.
    const from = parts.length ? parts[parts.length - 1]!.lastRowid + 1 : 0;
    // The probe reads the TIMESTAMP index (covering, forced), never the rowid key. The earlier form
    // (`rowid >= ? AND timestamp < ? ORDER BY rowid LIMIT 1`) was planned as a scan of the rowid primary key with a filter:
    // when no old row remained it read EVERY row after `from`, whole (2.3M rows, ~1 GB on faithnet's vault), and D1 answered
    // "DB is overloaded" (2026-12-04, first run; nothing was deleted). Through the index the probe touches only entries older
    // than the cutoff, which are this run's own not-yet-deleted parts (at most MAX_PARTS_PER_RUN x PART_MAX_ROWS) plus any
    // backlog it is about to archive; it ends at the first entry >= the cutoff. The answer is still the smallest rowid.
    const next = await db.prepare(`SELECT min(rowid) AS r FROM audit_events INDEXED BY idx_audit_events_timestamp WHERE timestamp < ? AND rowid >= ?${extra}`).bind(cutoff, from).first<{ r: number | null }>();
    if (!next || next.r === null || next.r === undefined) break;
    if (parts.length >= maxParts) { more = true; break; }
    const res = await db.prepare(`SELECT ${selectList} FROM audit_events WHERE rowid >= ? AND rowid < ? AND timestamp < ?${extra} ORDER BY rowid LIMIT ?`).bind(next.r, next.r + PART_MAX_ROWID_SPAN, cutoff, partRows).all<Record<string, unknown>>();
    const rows = res.results ?? [];
    if (!rows.length) break;
    const ordered = rows.map((r) => { const o: Record<string, unknown> = {}; for (const c of t.columns) o[c] = r[c] ?? null; return o; });
    const plain = new TextEncoder().encode(ordered.map((o) => JSON.stringify(o)).join('\n') + '\n');
    const first = ordered[0]!, last = ordered[ordered.length - 1]!;
    const key = `${PARTS_PREFIX}${runDate}/rowid-${pad10(Number(first.rowid))}-${pad10(Number(last.rowid))}.ndjson.gz`;
    const sha256Uncompressed = await sha256Hex(plain);
    let storedBytes: number, sha256Stored: string;
    if (await bucket.head(key)) {
      // Same range already archived (a crashed earlier run today). Never a second, differing copy: it must be IDENTICAL.
      const existing = await readObject(bucket, key);
      if ((await sha256Hex(await gunzipBytes(existing))) !== sha256Uncompressed) throw new Error(`part ${key} already exists and differs from the rows now in the table — refusing to write a second copy`);
      storedBytes = existing.length; sha256Stored = await sha256Hex(existing);
    } else {
      const stored = await gzipBytes(plain);
      await bucket.put(key, stored, { httpMetadata: { contentType: 'application/gzip' } });
      storedBytes = stored.length; sha256Stored = await sha256Hex(stored);
    }
    for (const o of ordered) { const d = String(o.timestamp).slice(0, 10); perDay[d] = (perDay[d] ?? 0) + 1; }
    parts.push({
      key, firstRowid: Number(first.rowid), lastRowid: Number(last.rowid), rowCount: ordered.length,
      firstTimestamp: String(first.timestamp), lastTimestamp: String(last.timestamp),
      uncompressedBytes: plain.length, sha256Uncompressed, storedBytes, sha256Stored,
    });
  }
  return { parts, perDay, more };
}

async function emit(t: RetentionTable, log: ReturnType<typeof logger>, event: Parameters<NonNullable<RetentionTable['emitAudit']>>[0]): Promise<void> {
  if (!t.emitAudit) return;
  try { await t.emitAudit(event); }
  catch (e) { log('warn', 'audit-row-not-stored', { action: event.action, error: String(e).slice(0, 200) }); }
}

// ── the job ─────────────────────────────────────────────────────────────────────────────────────────────────
export async function runAuditRetentionFor(t: RetentionTable, input: RetentionInput, opts: RetentionOptions = {}): Promise<RetentionStatus> {
  const log = logger(t.logPrefix);
  const db = input.db;
  const now = opts.now ?? new Date();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxParts = opts.maxParts ?? MAX_PARTS_PER_RUN;
  const size = await readDatabaseSize(db);
  const st: RetentionStatus = { at: now.toISOString(), outcome: 'nothing_to_archive', stage: null, retentionDays: null, cutoff: null, rowsArchived: 0, rowsDeleted: 0, partsWritten: 0, more: false, manifestKey: null, size, sizeAfter: null, error: null };
  const alarmAction = `${t.logPrefix.split('.')[0]}.storage.alarm`;

  // The alarm runs whatever else happens — an estate with no bucket still learns its database is filling.
  if (size.level === 'error') { log('error', 'size-alarm', { bytes: size.bytes, percent: size.percent, threshold: SIZE_ERROR_RATIO }); await emit(t, log, { action: alarmAction, outcome: 'error', reason: `D1 at ${size.percent}% of 10 GB`, context: { bytes: size.bytes, percent: size.percent } }); }
  else if (size.level === 'warn') { log('warn', 'size-alarm', { bytes: size.bytes, percent: size.percent, threshold: SIZE_WARN_RATIO }); await emit(t, log, { action: alarmAction, outcome: 'success', reason: `D1 at ${size.percent}% of 10 GB`, context: { bytes: size.bytes, percent: size.percent } }); }
  else if (size.level === 'unreadable') log('error', 'size-unreadable', { note: 'D1 returned no size_after; the size alarm could not be evaluated' });

  const finish = async (): Promise<RetentionStatus> => {
    if (input.bucket) {
      try { st.sizeAfter = await readDatabaseSize(db); } catch { /* reported as unreadable above */ }
      try { await input.bucket.put(STATUS_KEY, JSON.stringify(st), { httpMetadata: { contentType: 'application/json' } }); }
      catch (e) { log('error', 'status-not-written', { error: String(e).slice(0, 200) }); }
    }
    log(st.outcome === 'failed' || st.outcome === 'config_invalid' ? 'error' : 'info', 'run', { ...st });
    return st;
  };

  const days = resolveRetentionDays(input.retentionDays);
  if (!days.ok) { st.outcome = 'config_invalid'; st.error = days.reason; return finish(); }
  st.retentionDays = days.days;
  if (!input.bucket) {
    st.outcome = 'disabled_no_bucket';
    st.error = 'no AUDIT_ARCHIVE binding: this estate declares no archive bucket, so audit_events is NOT pruned';
    log('warn', 'no-archive-bucket', { note: st.error });
    return finish();
  }
  const bucket = input.bucket;

  try {
    const cutoff = cutoffFor(now, days.days);
    st.cutoff = cutoff;

    // 1 — resume. The newest manifest is the head of the chain; if its rows are still in the table, finish it first.
    st.stage = 'list-manifests';
    const keys = await listManifestKeys(bucket);
    const headKey = keys[keys.length - 1];
    let prev: { key: string; sha256: string; manifest: Manifest } | null = null;
    if (headKey) { st.stage = 'read-head-manifest'; const { manifest, sha256 } = await loadManifest(bucket, headKey, t.format); prev = { key: headKey, sha256, manifest }; }
    if (prev) {
      st.stage = 'resume-verify';
      const pending = await loadPendingParts(bucket, db, prev.manifest, sleep);
      if (pending.size > 0) {
        st.stage = 'resume-delete';
        st.rowsDeleted += await deleteManifestRows(db, prev.manifest, pending, false, sleep);
        st.outcome = 'resumed_delete'; st.manifestKey = prev.key;
        log('info', 'resumed', { manifestKey: prev.key, rowsDeleted: st.rowsDeleted });
      }
    }

    // 2 + 3 — archive and read back
    st.stage = 'archive';
    const { parts, perDay, more } = await archiveParts(t, db, bucket, cutoff, now, maxParts, opts.partRows ?? PART_MAX_ROWS);
    st.more = more;
    if (!parts.length) { return finish(); }
    st.stage = 'verify-parts';
    const idsByKey = new Map<string, string[]>();
    const archivedRows: Record<string, unknown>[] = [];
    for (const p of parts) { const v = await verifyPartInR2(bucket, p); idsByKey.set(p.key, v.ids); if (t.chain) archivedRows.push(...v.rows); }
    // 3b — a chained table: the archived rows, READ BACK, must be an unbroken stretch of the chain that continues the
    // previous manifest's and is continued by the first row that stays. Otherwise nothing is deleted.
    let chainJoin: Record<string, unknown> | null = null;
    if (t.chain) {
      st.stage = 'verify-chain';
      chainJoin = await t.chain({ rows: archivedRows, previous: (prev?.manifest.chainJoin as Record<string, unknown> | undefined) ?? null, db });
    }

    // 4 — the manifest, hash-linked to its predecessor, then read back
    st.stage = 'manifest';
    const mKey = manifestKeyFor(cutoff);
    // The chain head is the newest manifest BY CUTOFF NAME. A manifest that would sort at or before it would never be the head
    // again and would break the next run's resume check — refuse, with nothing deleted (an anomaly: rows older than the
    // head's cutoff were all archived by it).
    if (prev && mKey < prev.key) throw new Error(`new cutoff ${cutoff} is earlier than the chain head ${prev.key}: refusing to start a manifest out of order`);
    if (await bucket.head(mKey)) { st.outcome = 'deferred'; st.error = `manifest ${mKey} already exists for this cutoff minute; nothing deleted, the next run continues`; return finish(); }
    // B2 (review 2026-12-03): two overlapping invocations must not fork the chain. Take a CREATE-ONLY claim on the slot after
    // the head (`next-of-<head sha256>`), under the bucket's lock prefix (added, never overwritten). The loser defers and
    // deletes nothing. A claim whose manifest never landed (its run died) is stale after CLAIM_STALE_MS and the next slot
    // (`.2`, `.3`…) is taken, again create-only.
    st.stage = 'claim-chain-slot';
    const claim = await claimChainSlot(bucket, prev?.sha256 ?? null, mKey, now);
    if (!claim.ok) { st.outcome = 'deferred'; st.error = `${claim.reason}; nothing deleted, the next run continues`; return finish(); }
    // …and the head must still be the one this run read (second check, immediately before the manifest put).
    const relisted = await listManifestKeys(bucket);
    if (relisted[relisted.length - 1] !== prev?.key) { st.outcome = 'deferred'; st.error = 'the manifest chain moved while this run was archiving; nothing deleted, the next run continues'; return finish(); }
    st.stage = 'manifest';
    const total = parts.reduce((n, p) => n + p.rowCount, 0);
    const lastRowid = parts[parts.length - 1]!.lastRowid;
    const lastRow = await db.prepare('SELECT rowid AS rowid, id, timestamp, inserted_at FROM audit_events WHERE rowid = ?').bind(lastRowid).first<Record<string, unknown>>();
    const nextRow = await db.prepare('SELECT rowid AS rowid, id, timestamp, inserted_at FROM audit_events WHERE rowid > ? ORDER BY rowid LIMIT 1').bind(lastRowid).first<Record<string, unknown>>();
    const schema = (await db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'audit_events' ORDER BY name").all()).results ?? [];
    const selectList = t.columns.map((c) => (c === 'rowid' ? 'rowid AS rowid' : c)).join(', ');
    const manifest: Manifest = {
      format: t.format,
      description: 'Rows of audit_events with timestamp < cutoff, archived before a bounded delete. One NDJSON object per row, keys in column order, rowid first; gzip; parts by rowid range.',
      database: { binding: t.databaseBinding, estate: input.estate ?? null, note: 'a Worker cannot read its D1 name or id; the estate and the bucket identify the database' },
      table: 'audit_events',
      schema,
      rowFormat: { columns: [...t.columns], types: 'every value is JSON null, a JSON string (TEXT), or a JSON safe integer (INTEGER: rowid, chain_id, chain_seq)' },
      cutoff: { iso: cutoff, nativeUnit: 'audit_events.timestamp is TEXT ISO-8601 UTC with milliseconds, compared lexically', epochMs: Date.parse(cutoff), fixedAt: now.toISOString(), retentionDays: days.days, rule: 'archived iff timestamp < cutoff; rows with timestamp >= cutoff are retained' },
      selection: `SELECT ${selectList} FROM audit_events WHERE rowid >= ? AND rowid < ? AND timestamp < '${cutoff}'${t.selectionSql ? ` AND (${t.selectionSql})` : ''} ORDER BY rowid LIMIT ${PART_MAX_ROWS} (per part; parts are at most ${PART_MAX_ROWS} rows and ${PART_MAX_ROWID_SPAN} rowids)`,
      totalRows: total,
      firstRowid: parts[0]!.firstRowid,
      lastRowid,
      perDayCounts: perDay,
      chainJoin: chainJoin
        ? { ...chainJoin, lastArchivedRow: lastRow, firstRowAfter: nextRow }
        : { hashChain: 'none: audit_events has no seq/prevHash/entryHash column; the order is rowid', lastArchivedRow: lastRow, firstRowAfter: nextRow },
      timeTravelBookmarkBefore: null,
      timeTravelBookmarkNote: 'a Worker cannot take a D1 Time Travel bookmark; the operator records one if wanted',
      run: { startedAt: now.toISOString(), job: t.job, capped: more },
      previousManifest: prev ? { key: prev.key, sha256: prev.sha256 } : null,
      ...(prev ? {} : { sequence: { first: true, note: 'no earlier manifest exists in this bucket; this is the first of the hash-linked sequence' } }),
      parts,
      partsDigest: { algorithm: 'sha256 over JSON.stringify(parts) (the array exactly as serialized in this field order)', value: await sha256Hex(new TextEncoder().encode(JSON.stringify(parts))) },
    };
    const mBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
    await bucket.put(mKey, mBytes, { httpMetadata: { contentType: 'application/json' } });
    const back = await readObject(bucket, mKey);
    if ((await sha256Hex(back)) !== (await sha256Hex(mBytes))) throw new Error(`manifest ${mKey} read back differs from what was written`);
    st.manifestKey = mKey; st.rowsArchived = total; st.partsWritten = parts.length;

    // 5 — delete only the archived row IDS of the verified parts (every part was read back above)
    st.stage = 'delete';
    st.rowsDeleted += await deleteManifestRows(db, manifest, idsByKey, true, sleep);
    st.outcome = 'archived_and_pruned'; st.stage = null;
    await emit(t, log, { action: `${t.logPrefix}.run`, outcome: 'success', reason: `archived and pruned ${st.rowsDeleted} rows older than ${cutoff}`, context: { manifestKey: mKey, rows: total, parts: parts.length } });
    return finish();
  } catch (e) {
    st.outcome = 'failed';
    st.error = (e instanceof Error ? e.message : String(e)).slice(0, 400);
    return finish();
  }
}

/** `/health` is unauthenticated, so it does NOT read D1 and reads R2 at most once per HEALTH_CACHE_MS per isolate: it serves
 *  the last run's stored summary (size as the run saw it, outcome, rows, manifest key). A job that died without finishing
 *  (CPU / memory / wall time) never writes a new summary, so the summary ages: `stale` is true past 2 hours. */
export const HEALTH_STALE_MS = 2 * 3_600_000;
export const HEALTH_CACHE_MS = 5 * 60_000;
const healthCache = new Map<string, { at: number; lastRun: RetentionStatus | null; error?: string }>();
export const resetHealthCache = (): void => { healthCache.clear(); };

export async function retentionHealthFor(t: Pick<RetentionTable, 'format'>, input: { bucket?: RetentionBucket; retentionDays?: string }, nowMs: number = Date.now()): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { bucketBound: !!input.bucket, retentionDays: resolveRetentionDays(input.retentionDays), thresholds: { warn: SIZE_WARN_RATIO, error: SIZE_ERROR_RATIO, capBytes: D1_CAP_BYTES } };
  if (!input.bucket) return { ...out, size: null, lastRun: null, stale: null, note: 'no archive bucket: audit_events is not pruned' };
  let cached = healthCache.get(t.format);
  if (!cached || nowMs - cached.at > HEALTH_CACHE_MS) {
    try {
      const o = await input.bucket.get(STATUS_KEY);
      cached = { at: nowMs, lastRun: o ? (JSON.parse(await o.text()) as RetentionStatus) : null };
    } catch (e) {
      cached = { at: nowMs, lastRun: null, error: `last run unreadable: ${String(e).slice(0, 120)}` };
    }
    healthCache.set(t.format, cached);
  }
  const last = cached.lastRun;
  out.lastRun = last;
  out.size = last ? (last.sizeAfter ?? last.size) : null;
  const age = last ? nowMs - Date.parse(last.at) : null;
  out.stale = last ? (age as number) > HEALTH_STALE_MS : true;
  out.lastRunAgeMinutes = age === null ? null : Math.round(age / 60_000);
  if (!last) out.note = cached.error ?? 'no retention run has been recorded yet';
  if (cached.error) out.error = cached.error;
  return out;
}
