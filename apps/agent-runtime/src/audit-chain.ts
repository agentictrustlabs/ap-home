// THE RUNTIME'S AUDIT STORE — required, hash-chained, retained (aims-w2 H10; audit 2026-12-02 H-6, runtime half).
//
// WHAT IS STORED HERE. Only the harness's AUTHORITY events (`harness-audit.ts`): mandate decisions, approval verdicts,
// the record written immediately before an act's effect, and the receipt of every act. Each is written through a
// RequiredAuditSink: a write that is not stored rejects, and the act it was for is DENIED. Plain reads, health and the
// Ask's planning turns are not stored here and do not depend on it (an Ask that only talks answers with this store down).
//
// WHERE. The table `audit_events` in the runtime's own D1, the `OPS` binding (`harness-ops-<estate>` / `<estate>-ops`),
// beside the operator view's `runs` index. Measured 2026-12-03: `harness-ops-faithnet` 71 MB (0.7 % of the 10 GB cap),
// every other runtime database under 0.6 MB, no audit table in any of them — before this file, the runtime's harness
// audit went to the console only (`buildAuditSink` writes to D1 only when a `DB` binding exists, and no estate binds one).
//
// THE CHAIN. Every row is stamped by `createHashChainAuditSink` (seq, prevHash, entryHash over the canonical event body,
// `posture` included), so an edited, deleted or reordered row is detected by `verifyAuditChain`. A chain forks when two
// writers stamp the same successor, so a chain has ONE writer:
//   - the unit is the runtime of one estate (`runtime:<ESTATE_ID>`): one chain per Worker deployment;
//   - its writer is ONE Durable Object instance (`AuditChainDO`, named `audit-chain`), which serializes appends;
//   - the head (seq, entryHash) is kept in that object's storage — the out-of-band anchor `verifyAuditChain` needs to
//     call a chain `authenticated` (`expectedHeadHash`), and the check that refuses to continue a chain whose newest
//     rows were removed (truncation) or rewritten;
//   - `UNIQUE(chain_unit, chain_seq)` makes a fork impossible to STORE even if a second writer ever existed (a
//     deploy-time overlap of two object instances): the second insert of a seq fails, that event is not stored, and
//     the act it was for is denied — never a second successor.
// The object restamps `timestamp` as max(now, the head's timestamp), so timestamps never decrease along the chain and
// "every row older than the cutoff" is always a PREFIX of the chain — the shape retention needs.
//
// RETENTION. The same job as the vault's (`@ap-home/shared/audit-retention`), with this table's columns, its own archive
// format and its own bucket (`<estate>-runtime-audit-archive`): it never archives the chain's newest row (so the head stays
// in the table and the chain always continues from a row that is there), and before it deletes anything it verifies the
// archived rows as one stretch of the chain, joined to the previous manifest's last hash and to the first row that stays.
// The manifest records that join (`chainJoin.lastArchived.entryHash` = the first retained row's `prevHash`), so
// `verifyAuditChain(retained, { startPrevHash: lastArchived.entryHash, expectedHeadHash: <the object's head> })` re-joins
// the chain across every prune.
import {
  createHashChainAuditSink, createRequiredAuditSink, createPiiGuardrailSink, verifyAuditChain, computeAuditEntryHash, GENESIS_HASH,
  type AuditEvent, type AuditChainStamp, type RequiredAuditSink,
} from '@agenticprimitives/audit';
import {
  runAuditRetentionFor, retentionHealthFor, BASE_AUDIT_COLUMNS,
  type RetentionTable, type RetentionDb, type RetentionBucket, type RetentionOptions, type RetentionStatus,
} from '@ap-home/shared/audit-retention';
import { isInternalCall, internalHeaders, type InternalMarkerEnv } from './internal-marker.js';

/** The cron that runs retention (declared per env in wrangler.toml; `scheduled` dispatches on it). */
export const RUNTIME_AUDIT_RETENTION_CRON = '17 * * * *';
export const RUNTIME_ARCHIVE_FORMAT = 'agenticprimitives.runtime.audit-archive/v1';
export const AUDIT_CHAIN_FORMAT = 'agenticprimitives.audit-chain/v1';
/** The one object that writes this Worker's chain. */
export const AUDIT_CHAIN_OBJECT = 'audit-chain';
export const chainUnitFor = (estate: string | undefined): string => `runtime:${estate && estate.trim() ? estate.trim() : 'local'}`;

/** The runtime table's columns, in archive order (rowid first): the vault's, plus posture and the chain stamp. */
export const RUNTIME_AUDIT_COLUMNS = [
  ...BASE_AUDIT_COLUMNS.filter((c) => c !== 'inserted_at'),
  'posture_json', 'chain_unit', 'chain_seq', 'chain_prev_hash', 'chain_entry_hash', 'inserted_at',
] as const;

const DDL = [
  `CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied', 'error')),
    correlation_id TEXT, actor_type TEXT, actor_id TEXT, subject_type TEXT, subject_id TEXT,
    reason TEXT, audience TEXT, chain_id INTEGER, digest TEXT, context_json TEXT,
    posture_json TEXT,
    chain_unit TEXT NOT NULL,
    chain_seq INTEGER NOT NULL,
    chain_prev_hash TEXT NOT NULL,
    chain_entry_hash TEXT NOT NULL,
    inserted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_events_chain ON audit_events (chain_unit, chain_seq)',
  'CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp ON audit_events (timestamp DESC)',
  'CREATE INDEX IF NOT EXISTS idx_audit_events_correlation ON audit_events (correlation_id)',
  'CREATE INDEX IF NOT EXISTS idx_audit_events_action_outcome ON audit_events (action, outcome)',
];

export async function ensureAuditTable(db: RetentionDb): Promise<void> {
  for (const sql of DDL) await db.prepare(sql).run();
}

// ── the row ⇄ event mapping (the chain is verified FROM the stored row, so the mapping must round-trip) ──────────────
type Row = Record<string, unknown>;
const nn = (v: unknown): v is NonNullable<unknown> => v !== null && v !== undefined;

export function eventToRow(e: AuditEvent, unit: string): Row {
  if (!e.chain) throw new Error(`audit event ${e.id} carries no chain stamp`);
  return {
    id: e.id, timestamp: e.timestamp, action: e.action, outcome: e.outcome,
    correlation_id: e.correlationId ?? null,
    actor_type: e.actor?.type ?? null, actor_id: e.actor?.id ?? null,
    subject_type: e.subject?.type ?? null, subject_id: e.subject?.id ?? null,
    reason: e.reason ?? null, audience: e.audience ?? null, chain_id: e.chainId ?? null, digest: e.digest ?? null,
    context_json: e.context ? JSON.stringify(e.context) : null,
    posture_json: e.posture ? JSON.stringify(e.posture) : null,
    chain_unit: unit, chain_seq: e.chain.seq, chain_prev_hash: e.chain.prevHash, chain_entry_hash: e.chain.entryHash,
  };
}

/** A stored row (from D1, or from an archived NDJSON line) back into the event that was hashed. */
export function rowToEvent(r: Row): AuditEvent {
  const e: AuditEvent = { id: String(r.id), timestamp: String(r.timestamp), action: String(r.action), outcome: r.outcome as AuditEvent['outcome'] };
  if (nn(r.correlation_id)) e.correlationId = String(r.correlation_id);
  if (nn(r.actor_type)) e.actor = { type: r.actor_type as NonNullable<AuditEvent['actor']>['type'], ...(nn(r.actor_id) ? { id: String(r.actor_id) } : {}) };
  if (nn(r.subject_type)) e.subject = { type: String(r.subject_type), id: nn(r.subject_id) ? String(r.subject_id) : '' };
  if (nn(r.reason)) e.reason = String(r.reason);
  if (nn(r.audience)) e.audience = String(r.audience);
  if (nn(r.chain_id)) e.chainId = Number(r.chain_id);
  if (nn(r.digest)) e.digest = String(r.digest) as AuditEvent['digest'];
  if (nn(r.context_json)) e.context = JSON.parse(String(r.context_json)) as AuditEvent['context'];
  if (nn(r.posture_json)) e.posture = JSON.parse(String(r.posture_json)) as AuditEvent['posture'];
  if (nn(r.chain_seq)) e.chain = { seq: Number(r.chain_seq), prevHash: String(r.chain_prev_hash), entryHash: String(r.chain_entry_hash) };
  return e;
}

/** The event exactly as a stored row will give it back — what is hashed, so what is verified is what was hashed. */
export function normalizeForChain(e: AuditEvent, unit: string): AuditEvent {
  const { chain: _c, ...body } = e; void _c;
  const once = rowToEvent(eventToRow({ ...body, chain: { seq: 0, prevHash: GENESIS_HASH, entryHash: GENESIS_HASH } } as AuditEvent, unit));
  delete once.chain;
  return once;
}

// ── the head anchor ─────────────────────────────────────────────────────────────────────────────────────────────────
export interface ChainHead { seq: number; entryHash: string; timestamp: string }
export interface HeadStore { get(): Promise<ChainHead | null | undefined>; put(head: ChainHead): Promise<void> }
const GENESIS_HEAD: ChainHead = { seq: -1, entryHash: GENESIS_HASH, timestamp: '' };

/** The chain cannot continue: its stored rows disagree with the head the object anchored. Acts stay denied until an
 *  operator looks — continuing would write rows that verify while hiding what was removed. */
export class ChainAnchorError extends Error {
  constructor(message: string) { super(message); this.name = 'ChainAnchorError'; }
}

export interface AppendResult { stored: true; seq: number; entryHash: string; timestamp: string }

/**
 * THE ONE WRITER of one chain (the body of `AuditChainDO`, separable so tests drive the real thing over a real SQLite).
 * Appends are serialized; the head is loaded from the table and checked against the anchor on first use and after any
 * failed write; a write whose outcome is unknown is looked up by id before it is reported.
 */
export class AuditChainWriter {
  private head: ChainHead | null = null;
  private ensured = false;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly db: RetentionDb, private readonly store: HeadStore, readonly unit: string, private readonly clock: () => number = () => Date.now()) {}

  append(event: AuditEvent): Promise<AppendResult> {
    const run = this.tail.then(() => this.appendNow(event));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** The anchored head (after reconciling with the table). */
  currentHead(): Promise<ChainHead> {
    const run = this.tail.then(async () => { await this.ensure(); return (this.head ??= await this.load()); });
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async ensure(): Promise<void> {
    if (this.ensured) return;
    await ensureAuditTable(this.db);
    this.ensured = true;
  }

  private async load(): Promise<ChainHead> {
    const row = await this.db.prepare('SELECT chain_seq AS seq, chain_entry_hash AS entryHash, timestamp FROM audit_events WHERE chain_unit = ? ORDER BY chain_seq DESC LIMIT 1').bind(this.unit).first<{ seq: number; entryHash: string; timestamp: string }>();
    const stored = (await this.store.get()) ?? null;
    const inTable: ChainHead | null = row ? { seq: Number(row.seq), entryHash: String(row.entryHash), timestamp: String(row.timestamp) } : null;
    if (!stored) return inTable ?? GENESIS_HEAD;
    if (!inTable) throw new ChainAnchorError(`chain ${this.unit}: the table holds none of its rows, but its anchored head is seq ${stored.seq} — rows were removed; refusing to continue the chain`);
    if (inTable.seq < stored.seq) throw new ChainAnchorError(`chain ${this.unit}: the table's newest row is seq ${inTable.seq}, the anchored head is seq ${stored.seq} — the newest rows were removed; refusing to continue the chain`);
    if (inTable.seq === stored.seq && inTable.entryHash !== stored.entryHash) throw new ChainAnchorError(`chain ${this.unit}: the row at the anchored head (seq ${stored.seq}) has another hash — it was rewritten; refusing to continue the chain`);
    // A row past the anchor is one this writer stored and could not anchor (it stopped between the two): adopt it.
    return inTable;
  }

  private async appendNow(event: AuditEvent): Promise<AppendResult> {
    await this.ensure();
    for (let attempt = 1; ; attempt++) {
      const head = (this.head ??= await this.load());
      const nowIso = new Date(this.clock()).toISOString();
      const timestamp = head.timestamp && head.timestamp > nowIso ? head.timestamp : nowIso;
      const body = normalizeForChain({ ...event, timestamp }, this.unit);
      let stamp: AuditChainStamp | null = null;
      const store = createRequiredAuditSink(async (ev: AuditEvent) => {
        const row = eventToRow(ev, this.unit);
        // What a verifier will recompute from the stored row must be what was hashed; refuse to store anything else.
        const back = rowToEvent(row);
        if ((await computeAuditEntryHash(back, ev.chain!.seq, ev.chain!.prevHash)) !== ev.chain!.entryHash) throw new Error(`audit event ${ev.id} does not round-trip through its stored row`);
        const cols = Object.keys(row);
        const r = await this.db.prepare(`INSERT INTO audit_events (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...cols.map((c) => row[c])).run();
        if (r?.success === false || r?.meta?.changes !== 1) throw new Error(`audit event ${ev.id} was not stored (changes=${String(r?.meta?.changes)})`);
        stamp = ev.chain!;
        return { stored: true } as const;
      });
      const chained = createHashChainAuditSink(store, { resumeFrom: { seq: head.seq + 1, prevHash: head.entryHash } });
      try {
        await chained.write(body);
        const s = stamp as AuditChainStamp | null;
        if (!s) throw new Error('the chained write resolved without a stamp');
        const next: ChainHead = { seq: s.seq, entryHash: s.entryHash, timestamp };
        this.head = next;
        // The anchor. A failure here leaves the row stored and the anchor one behind: the next load adopts the row.
        try { await this.store.put(next); } catch (e) { console.error(JSON.stringify({ level: 'error', event: 'runtime.audit-chain.anchor-not-written', unit: this.unit, seq: next.seq, error: String(e).slice(0, 200) })); }
        return { stored: true, seq: s.seq, entryHash: s.entryHash, timestamp };
      } catch (e) {
        this.head = null; // reload from the table before the next append
        // An insert that failed AFTER it landed (a lost response) stored the event: say so, never store it twice.
        const landed = await this.db.prepare('SELECT chain_seq AS seq, chain_entry_hash AS entryHash, timestamp FROM audit_events WHERE id = ? AND chain_unit = ?').bind(event.id, this.unit).first<{ seq: number; entryHash: string; timestamp: string }>().catch(() => null);
        if (landed) return { stored: true, seq: Number(landed.seq), entryHash: String(landed.entryHash), timestamp: String(landed.timestamp) };
        // A seq taken by another writer (UNIQUE): the same append again, from the head the table now has. Bounded.
        if (/UNIQUE|constraint/i.test(String(e)) && attempt < 3) continue;
        throw e;
      }
    }
  }
}

// ── the Durable Object ──────────────────────────────────────────────────────────────────────────────────────────────
export interface AuditChainEnv extends InternalMarkerEnv {
  OPS?: D1Database;
  ESTATE_ID?: string;
}

/** One instance per Worker (`idFromName(AUDIT_CHAIN_OBJECT)`): the chain's only writer and its head's anchor. Serving
 *  plane for the head (a wipe is detected, never silently healed); the RECORD is the D1 table and its R2 archive. */
export class AuditChainDO {
  private writer: AuditChainWriter | null = null;
  constructor(private readonly state: DurableObjectState, private readonly env: AuditChainEnv) {}

  private writerFor(): AuditChainWriter | null {
    if (!this.env.OPS) return null;
    return (this.writer ??= new AuditChainWriter(this.env.OPS as unknown as RetentionDb, {
      get: () => this.state.storage.get<ChainHead>('head'),
      put: (h) => this.state.storage.put('head', h),
    }, chainUnitFor(this.env.ESTATE_ID)));
  }

  async fetch(request: Request): Promise<Response> {
    if (!isInternalCall(request, this.env)) return Response.json({ ok: false, error: 'internal only' }, { status: 403 });
    const w = this.writerFor();
    if (!w) return Response.json({ ok: false, error: 'this runtime has no audit database bound (OPS)' }, { status: 503 });
    const body = (await request.json().catch(() => null)) as { op?: string; event?: AuditEvent } | null;
    try {
      if (body?.op === 'append' && body.event && typeof body.event.id === 'string') {
        const r = await w.append(body.event);
        return Response.json({ ok: true, ...r });
      }
      if (body?.op === 'head') return Response.json({ ok: true, unit: w.unit, head: await w.currentHead() });
      return Response.json({ ok: false, error: 'op must be append (with an event) or head' }, { status: 400 });
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      console.error(JSON.stringify({ level: 'error', event: 'runtime.audit-chain.append-failed', unit: w.unit, anchor: e instanceof ChainAnchorError, error }));
      return Response.json({ ok: false, error }, { status: 500 });
    }
  }
}

// ── the Worker's side: a RequiredAuditSink over the object ─────────────────────────────────────────────────────────
export interface ChainedSinkEnv extends InternalMarkerEnv {
  OPS?: D1Database;
  AUDIT_CHAIN?: DurableObjectNamespace;
}

/** The required, chained sink of this Worker, or `null` when its store is not bound (no `OPS` or no `AUDIT_CHAIN`) — the
 *  harness then DENIES every act and says why (`harness-audit.ts`); it never falls back to a best-effort sink. The PII
 *  guardrail redacts before the event leaves for the object, so the redacted form is the one hashed and stored. */
export function chainedAuditSinkFor(env: ChainedSinkEnv): RequiredAuditSink | null {
  if (!env.OPS || !env.AUDIT_CHAIN) return null;
  const ns = env.AUDIT_CHAIN;
  return createPiiGuardrailSink(createRequiredAuditSink(async (event: AuditEvent) => {
    const stub = ns.get(ns.idFromName(AUDIT_CHAIN_OBJECT));
    const res = await stub.fetch('https://audit-chain/append', { method: 'POST', headers: internalHeaders(env), body: JSON.stringify({ op: 'append', event }) });
    const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!res.ok || out.ok !== true) throw new Error(`audit event ${event.id} was not stored: ${out.error ?? `status ${res.status}`}`);
    return { stored: true } as const;
  }), { mode: 'redact' });
}

/** The same sink over a writer in this process (tests, and any host that owns the writer itself). */
export function chainedAuditSinkOver(writer: AuditChainWriter): RequiredAuditSink {
  return createPiiGuardrailSink(createRequiredAuditSink(async (event: AuditEvent) => { await writer.append(event); return { stored: true } as const; }), { mode: 'redact' });
}

// ── retention of this table ─────────────────────────────────────────────────────────────────────────────────────────
type JoinPoint = { seq: number; entryHash?: string; prevHash?: string; id: string };

/** Before any row is deleted: the archived rows, as read back from R2, are one unbroken stretch of ONE chain that continues
 *  the previous manifest's last archived row (or starts at the genesis), and the first row that stays links to the last
 *  archived one. Returns the join written into the manifest; throws otherwise (nothing is deleted). */
export const runtimeChainJoin: NonNullable<RetentionTable['chain']> = async ({ rows, previous, db }) => {
  if (!rows.length) throw new Error('no archived rows to join');
  const units = new Set(rows.map((r) => String(r.chain_unit)));
  if (units.size !== 1) throw new Error(`the archived rows span ${units.size} chains (${[...units].join(', ')}); refusing`);
  const unit = [...units][0]!;
  const events = rows.map(rowToEvent);
  if (events.some((e) => !e.chain)) throw new Error('an archived row carries no chain stamp');
  const first = events[0]!.chain!, last = events[events.length - 1]!.chain!;
  const prevLast = (previous?.lastArchived ?? null) as JoinPoint | null;
  if (previous && previous.unit !== unit) throw new Error(`the previous manifest is for chain ${String(previous.unit)}, these rows for ${unit}`);
  if (prevLast && first.seq !== prevLast.seq + 1) throw new Error(`the archived stretch starts at seq ${first.seq}, the previous manifest ended at seq ${prevLast.seq}`);
  if (!prevLast && first.seq !== 0) throw new Error(`the first archive of chain ${unit} must start at its genesis (seq 0), not seq ${first.seq}`);
  const startPrevHash = prevLast?.entryHash ?? GENESIS_HASH;
  const v = await verifyAuditChain(events, { startPrevHash });
  if (v.status === 'broken') throw new Error(`the archived rows do not verify as one chain: ${v.reason} (row ${v.brokenAt})`);
  const next = await db.prepare('SELECT id, chain_seq AS seq, chain_prev_hash AS prevHash FROM audit_events WHERE chain_unit = ? AND chain_seq = ?').bind(unit, last.seq + 1).first<{ id: string; seq: number; prevHash: string }>();
  if (!next) throw new Error(`the row after the archived stretch (seq ${last.seq + 1}) is not in the table; the chain's newest row is never archived`);
  if (next.prevHash !== last.entryHash) throw new Error(`the first retained row (seq ${next.seq}) does not link to the last archived one`);
  return {
    hashChain: `${AUDIT_CHAIN_FORMAT}: createHashChainAuditSink, one writer (AuditChainDO), UNIQUE(chain_unit, chain_seq)`,
    unit,
    firstArchived: { seq: first.seq, prevHash: first.prevHash, id: events[0]!.id },
    lastArchived: { seq: last.seq, entryHash: last.entryHash, id: events[events.length - 1]!.id },
    firstRetained: { seq: Number(next.seq), prevHash: next.prevHash, id: next.id },
    verifiedFrom: prevLast ? 'previous manifest lastArchived.entryHash' : 'genesis',
    verified: v.status,
    rejoin: 'verifyAuditChain(retained rows ordered by chain_seq, { startPrevHash: lastArchived.entryHash, expectedHeadHash: <AuditChainDO head> })',
  };
};

export interface RuntimeRetentionEnv {
  OPS?: D1Database;
  AUDIT_ARCHIVE?: R2Bucket;
  ESTATE_ID?: string;
}

export function runtimeRetentionTable(emitAudit?: RetentionTable['emitAudit']): RetentionTable {
  return {
    format: RUNTIME_ARCHIVE_FORMAT,
    logPrefix: 'runtime.audit-retention',
    columns: RUNTIME_AUDIT_COLUMNS,
    databaseBinding: 'OPS',
    job: 'apps/agent-runtime/src/audit-chain.ts',
    // Never the chain's newest row: the head stays in the table, so the chain always continues from a row that is there.
    selectionSql: 'chain_seq < (SELECT max(h.chain_seq) FROM audit_events AS h WHERE h.chain_unit = audit_events.chain_unit)',
    chain: runtimeChainJoin,
    ...(emitAudit ? { emitAudit } : {}),
  };
}

/** The hourly job. No database ⇒ said and skipped. The window is the shared default (30 days): this Worker is at the
 *  text-binding limit, so it takes no `AUDIT_RETENTION_DAYS` variable. */
export async function runRuntimeAuditRetention(env: RuntimeRetentionEnv & ChainedSinkEnv, opts: RetentionOptions = {}): Promise<RetentionStatus | null> {
  if (!env.OPS) { console.error(JSON.stringify({ level: 'error', event: 'runtime.audit-retention.no-database', note: 'no OPS binding: the runtime audit store is not bound, so nothing is retained or pruned' })); return null; }
  const db = env.OPS as unknown as RetentionDb;
  await ensureAuditTable(db);
  const sink = chainedAuditSinkFor(env);
  const emitAudit: RetentionTable['emitAudit'] = sink
    ? async (e) => { await sink.write({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), action: e.action, outcome: e.outcome, actor: { type: 'service', id: 'audit-retention' }, reason: e.reason, context: e.context }); }
    : undefined;
  return runAuditRetentionFor(runtimeRetentionTable(emitAudit), {
    db, ...(env.AUDIT_ARCHIVE ? { bucket: env.AUDIT_ARCHIVE as unknown as RetentionBucket } : {}), estate: env.ESTATE_ID ?? null,
  }, opts);
}

/** For `/health`: no D1 read; the archive's last-run summary (size, outcome) at most once per 5 minutes per isolate. */
export async function runtimeAuditHealth(env: RuntimeRetentionEnv & ChainedSinkEnv, nowMs: number = Date.now()): Promise<Record<string, unknown>> {
  const retention = await retentionHealthFor({ format: RUNTIME_ARCHIVE_FORMAT }, { ...(env.AUDIT_ARCHIVE ? { bucket: env.AUDIT_ARCHIVE as unknown as RetentionBucket } : {}) }, nowMs);
  const size = retention.size as { level?: string } | null;
  return {
    alarm: size?.level === 'error' ? 'over 90% of the D1 cap' : size?.level === 'warn' ? 'over 70% of the D1 cap' : size?.level === 'unreadable' ? 'size unreadable' : null,
    store: { bound: !!(env.OPS && env.AUDIT_CHAIN), database: 'OPS', unit: chainUnitFor(env.ESTATE_ID), chained: true, required: 'acts, mandate decisions, approval verdicts' },
    ...retention,
  };
}

/** Re-join the chain after a prune: the rows still in the table, from the last manifest's join (or the genesis), ending at
 *  the anchored head when one is given (`authenticated`); without a head the best answer is `integrity-only`. */
export async function verifyRetainedChain(db: RetentionDb, unit: string, join: { lastArchived?: { entryHash: string } } | null, head?: ChainHead) {
  const rows = (await db.prepare(`SELECT ${RUNTIME_AUDIT_COLUMNS.map((c) => (c === 'rowid' ? 'rowid AS rowid' : c)).join(', ')} FROM audit_events WHERE chain_unit = ? ORDER BY chain_seq`).bind(unit).all<Row>()).results ?? [];
  return verifyAuditChain(rows.map(rowToEvent), {
    startPrevHash: join?.lastArchived?.entryHash ?? GENESIS_HASH,
    ...(head ? { expectedHeadHash: head.entryHash, expectedEndSeq: head.seq } : {}),
  });
}
