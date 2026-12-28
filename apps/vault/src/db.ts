// D1-backed profile + JTI access.
//
// Replaces the better-sqlite3 db from the Node version. Same SQL shape;
// same INSERT … ON CONFLICT … RETURNING atomic pattern for JTI.

import type { JtiStore } from '@agenticprimitives/delegation';
import { contextJsonOf } from './audit-posture';
import { createRequiredAuditSink, type AuditEvent, type RequiredAuditSink } from '@agenticprimitives/audit';

export interface Profile {
  owner_address: string;
  full_name: string;
  email: string;
  phone: string | null;
  notes: string | null;
  updated_at: string;
}

/** Pure seed builder (no DB write) — the encrypted vault adapter materializes +
 *  seals the demo profile into `vault_objects` on first read (the plaintext
 *  `profiles` table was dropped in migration 0007). */
export function buildSeedProfile(owner: string): Profile {
  return {
    owner_address: owner.toLowerCase(),
    full_name: `Demo User (${owner.slice(0, 6)}…${owner.slice(-4)})`,
    email: `${owner.slice(2, 10)}@demo.agenticprimitives.local`,
    phone: '+1-555-0100',
    notes: 'Seeded by demo-mcp.',
    updated_at: new Date().toISOString(),
  };
}

// JtiStore backed by D1. INSERT…ON CONFLICT…RETURNING gives us atomic
// increment-and-read per spec 205 §5.
export function createD1JtiStore(db: D1Database, table: string = 'token_usage'): JtiStore {
  return {
    // NEW-DELEGATION-JTI-AMP-1 — read-only replay peek (no increment). verify calls this before the on-chain
    // reads so a replayed token is rejected without RPC amplification. Returns true iff already at/over limit.
    async peekConsumed(jti: string, limit: number) {
      const row = await db.prepare(`SELECT usage, inflight FROM ${table} WHERE jti = ?`).bind(jti).first<{ usage: number; inflight: number }>();
      if (!row) return false;
      return (row.usage + (row.inflight ?? 0)) >= limit;
    },
    async trackUsage(jti: string, limit: number) {
      const row = await db
        .prepare(
          `INSERT INTO ${table} (jti, usage) VALUES (?, 1)
           ON CONFLICT(jti) DO UPDATE SET usage = usage + 1
           RETURNING usage`,
        )
        .bind(jti)
        .first<{ usage: number }>();
      const current = row?.usage ?? 1;
      return { usage: current, allowed: current <= limit };
    },
    // spec 290 §3 / MRT-1 — two-phase reserve. withDelegation defaults to
    // usageMode:'reserve' when a Stage-2 soft limiter is present (a throttled 429
    // must RELEASE the reserved use, never burn it). Without this the D1 store had
    // only trackUsage and verifyDelegationToken failed closed for every gated call
    // (token.ts:972). D1 is SQLite dialect → identical two-phase SQL to
    // createSqliteJtiStore (mcp-runtime/src/jti-stores.ts:173). Requires the
    // `inflight` column (migration 0009). Atomic: reserve iff usage+inflight<limit;
    // commit moves a slot in-flight→committed; release frees it (usage NEVER drops).
    async reserveUsage(jti: string, limit: number) {
      const row = await db
        .prepare(
          `INSERT INTO ${table} (jti, usage, inflight) VALUES (?, 0, 1)
           ON CONFLICT(jti) DO UPDATE SET inflight = inflight + 1 WHERE usage + inflight < ?
           RETURNING usage`,
        )
        .bind(jti, limit)
        .first<{ usage: number }>();
      if (!row) return { allowed: false };
      let settled = false;
      return {
        allowed: true,
        reservation: {
          async commit() {
            if (settled) return;
            settled = true;
            await db.prepare(`UPDATE ${table} SET usage = usage + 1, inflight = inflight - 1 WHERE jti = ?`).bind(jti).run();
          },
          async release() {
            if (settled) return;
            settled = true;
            await db.prepare(`UPDATE ${table} SET inflight = inflight - 1 WHERE jti = ?`).bind(jti).run();
          },
        },
      };
    },
  };
}

/**
 * Durable D1 audit sink (audit C3 pass 3b). Appends each event to the
 * `audit_events` table created by migration 0002. Append-only — the
 * application code has no UPDATE/DELETE path.
 *
 * A REQUIRED sink (audit H-6 / spec 448 rule 7, `createRequiredAuditSink`): a write resolves `{ stored: true }` only
 * when D1 reports exactly one row inserted, and rejects otherwise — a failed insert, or an insert D1 did not count.
 * Whether that failure breaks the request is the composer's decision, never the sink's: `composeSinks` (fail-soft
 * telemetry) logs it; `composeFailHardSinks` (required events — a key release, an authority accept) rethrows it, so
 * the caller refuses the sensitive operation when nothing was stored.
 */
export function createD1AuditSink(
  db: D1Database,
  table: string = 'audit_events',
): RequiredAuditSink {
  return createRequiredAuditSink(async (event: AuditEvent) => {
    const r = (await db
      .prepare(
        `INSERT INTO ${table} (
          id, timestamp, action, outcome, correlation_id,
          actor_type, actor_id, subject_type, subject_id,
          reason, audience, chain_id, digest, context_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        event.id,
        event.timestamp,
        event.action,
        event.outcome,
        event.correlationId ?? null,
        event.actor?.type ?? null,
        event.actor?.id ?? null,
        event.subject?.type ?? null,
        event.subject?.id ?? null,
        event.reason ?? null,
        event.audience ?? null,
        event.chainId ?? null,
        event.digest ?? null,
        contextJsonOf(event),
      )
      .run()) as { success?: boolean; meta?: { changes?: number } } | null;
    const changes = r?.meta?.changes;
    if (r?.success === false || changes !== 1) throw new Error(`audit event ${event.id} was not stored (changes=${String(changes)})`);
    return { stored: true } as const;
  });
}

// ─── Person PII + Org sensitive — record shapes ──────────────────────
//
// These are the payload TYPES the vault seals/returns (the plaintext
// person_pii/org_sensitive tables + their accessors were dropped in
// migration 0006 — all reads now go through the encrypted `vault_objects`
// store via demoVault). Only the type defs + the seed builders below remain.

export interface PersonPii {
  subject_address: string;
  full_name: string;
  email: string;
  phone: string | null;
  dob: string | null;
  ssn_last4: string | null;
  postal_address: string | null;
  notes: string | null;
  updated_at: string;
}

export interface OrgSensitive {
  org_address: string;
  legal_name: string;
  ein: string | null;
  incorporated_in: string | null;
  ytd_revenue_usd: number | null;
  active_contracts: number | null;
  pending_litigation: number | null;
  primary_banking: string | null;
  notes: string | null;
  updated_at: string;
}

// ─── spec 277 Phase 2 — envelope-encrypted vault storage ───────────────
//
// Pure seed builders (no DB write) so the encrypted vault adapter can
// materialize the demo PII/org defaults and seal them into `vault_objects`
// directly on first read.

export function buildSeedPii(subject: string): PersonPii {
  const addr = subject.toLowerCase();
  return {
    subject_address: addr,
    full_name: `Demo Person (${subject.slice(0, 6)}…${subject.slice(-4)})`,
    email: `${subject.slice(2, 10).toLowerCase()}@demo.agenticprimitives.local`,
    phone: '+1-555-0142',
    dob: '1985-06-15',
    ssn_last4: subject.slice(-4),
    postal_address: '1 Demo Way, Springfield, IL 62701',
    notes: 'Seeded by demo-mcp.',
    updated_at: new Date().toISOString(),
  };
}

export function buildSeedOrgSensitive(orgAddress: string): OrgSensitive {
  return {
    org_address: orgAddress.toLowerCase(),
    legal_name: 'Acme Construction LLC',
    ein: '87-4421099',
    incorporated_in: 'Delaware',
    ytd_revenue_usd: 12_840_000,
    active_contracts: 14,
    pending_litigation: 0,
    primary_banking: 'Chase Business · acct ****8821',
    notes: 'Seeded by demo-mcp.',
    updated_at: new Date().toISOString(),
  };
}

export interface VaultObjectRow {
  owner_address: string;
  resource: string;
  classification: string;
  ciphertext_b64: string;
  wrapped_dek_b64: string;
  crypto_meta: string; // JSON: { alg, dekKid, keyVersion, aadHash }
  /** spec 322 W3 — optimistic concurrency: increments on every upsert; callers MAY CAS on it. */
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** Read one live encrypted vault object; `null` if absent or tombstoned. */
export async function getVaultObjectRow(
  db: D1Database,
  owner: string,
  resource: string,
): Promise<VaultObjectRow | null> {
  return (
    (await db
      .prepare(
        'SELECT * FROM vault_objects WHERE owner_address = ? AND resource = ? AND deleted_at IS NULL',
      )
      .bind(owner.toLowerCase(), resource)
      .first<VaultObjectRow>()) ?? null
  );
}

/** Upsert an encrypted vault object (clears any tombstone). `rev` increments on every update
 *  (spec 322 W3). When `expectedRev` is passed, the update applies ONLY if the stored rev matches —
 *  an atomic compare-and-swap; a mismatch throws VaultRevConflictError instead of clobbering
 *  (defense-in-depth: the per-principal DO is the ordering authority; out-of-band writers are
 *  REJECTED, never silently merged). */
export class VaultRevConflictError extends Error {
  constructor(resource: string) { super(`vault_rev_conflict: ${resource}`); }
}
export async function putVaultObjectRow(
  db: D1Database,
  row: Pick<VaultObjectRow, 'owner_address' | 'resource' | 'classification' | 'ciphertext_b64' | 'wrapped_dek_b64' | 'crypto_meta'>,
  expectedRev?: number,
): Promise<void> {
  const UPSERT = `INSERT INTO vault_objects (owner_address, resource, classification, ciphertext_b64, wrapped_dek_b64, crypto_meta, rev)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(owner_address, resource) DO UPDATE SET
         classification = excluded.classification,
         ciphertext_b64 = excluded.ciphertext_b64,
         wrapped_dek_b64 = excluded.wrapped_dek_b64,
         crypto_meta = excluded.crypto_meta,
         updated_at = CURRENT_TIMESTAMP,
         deleted_at = NULL,
         rev = vault_objects.rev + 1`;
  const owner = row.owner_address.toLowerCase();
  // No expected rev → an UNCONDITIONAL upsert (the common path — CAS is opt-in and currently unwired).
  // A `WHERE ? IS NULL OR rev = ?` conditional on every write is pure downside: if that predicate ever
  // fails to match (a null-binding / evaluation quirk), the DO UPDATE writes NOTHING yet `changes`
  // is not checked when expectedRev is undefined — a silent write-that-doesn't-stick (2026-07-11).
  if (expectedRev === undefined) {
    await db.prepare(UPSERT).bind(owner, row.resource, row.classification, row.ciphertext_b64, row.wrapped_dek_b64, row.crypto_meta).run();
    return;
  }
  // Explicit CAS: the conditional DO UPDATE writes only when the stored rev matches; changes=0 ⇒ conflict.
  const res = await db
    .prepare(`${UPSERT}\n       WHERE vault_objects.rev = ?`)
    .bind(owner, row.resource, row.classification, row.ciphertext_b64, row.wrapped_dek_b64, row.crypto_meta, expectedRev)
    .run();
  if ((res.meta?.changes ?? 1) === 0) {
    throw new VaultRevConflictError(row.resource);
  }
}

/** Read one encrypted vault object INCLUDING a tombstoned one (the paged Library index must tell "deleted" from
 *  "never existed"); `null` only if no row was ever written. */
export async function getVaultObjectRowAny(db: D1Database, owner: string, resource: string): Promise<VaultObjectRow | null> {
  return (
    (await db.prepare('SELECT * FROM vault_objects WHERE owner_address = ? AND resource = ?').bind(owner.toLowerCase(), resource).first<VaultObjectRow>()) ?? null
  );
}

/** A record's version for a guarded write: its rev when live, -2 when tombstoned, -1 when no row exists. */
export const revToken = (row: Pick<VaultObjectRow, 'rev' | 'deleted_at'> | null): number => (!row ? -1 : row.deleted_at ? -2 : row.rev);

/**
 * A GUARDED UPSERT — one SQL statement, so atomic: it writes only if the record's own version is `expectRev` (when given)
 * AND another record's version is `guard.rev` (when given), both as `revToken` reads them. Either check failing writes
 * nothing and throws VaultRevConflictError. This is what lets the paged Library index make its root swap a
 * compare-and-set, make the switch depend on the legacy record not having moved, and make a legacy write depend on the
 * root not having moved — with no window between the check and the write.
 */
export async function putVaultObjectRowGuarded(
  db: D1Database,
  row: Pick<VaultObjectRow, 'owner_address' | 'resource' | 'classification' | 'ciphertext_b64' | 'wrapped_dek_b64' | 'crypto_meta'>,
  cond: { expectRev?: number; guard?: { resource: string; rev: number }; requireLive?: readonly string[];
    createLimit?: { prefix: string; max: number } },
): Promise<void> {
  const owner = row.owner_address.toLowerCase();
  const TOKEN = (alias: string) => `COALESCE((SELECT CASE WHEN ${alias}.deleted_at IS NULL THEN ${alias}.rev ELSE -2 END FROM vault_objects ${alias} WHERE ${alias}.owner_address = ? AND ${alias}.resource = ?), -1)`;
  const conds: string[] = [];
  const params: unknown[] = [];
  if (cond.expectRev !== undefined) { conds.push(`${TOKEN('s')} = ?`); params.push(owner, row.resource, cond.expectRev); }
  if (cond.guard) { conds.push(`${TOKEN('g')} = ?`); params.push(owner, cond.guard.resource, cond.guard.rev); }
  // Bound the live family in the same statement as the insert. Parallel
  // creates at the last slot must never both observe space and commit.
  if (cond.createLimit) {
    const { prefix, max } = cond.createLimit;
    if (cond.expectRev !== -1 || !row.resource.startsWith(prefix) || !/^[\x21-\x7d]+$/.test(prefix) ||
        !Number.isSafeInteger(max) || max < 1) throw Error('vault_create_limit_invalid');
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    conds.push('(SELECT count(*) FROM vault_objects c WHERE c.owner_address=? AND c.resource>=? AND c.resource<? AND c.deleted_at IS NULL) < ?');
    params.push(owner, prefix, end, max);
  }
  // Every named record live AT THE MOMENT of the write — the paged index's root never commits naming a page that a
  // concurrent tombstone removed between a check and the write.
  const live = [...new Set(cond.requireLive ?? [])];
  if (live.length) {
    if (live.length > 80) throw new Error('requireLive: at most 80 records per guarded write');
    conds.push(`(SELECT COUNT(*) FROM vault_objects l WHERE l.owner_address = ? AND l.deleted_at IS NULL AND l.resource IN (${live.map(() => '?').join(',')})) = ?`);
    params.push(owner, ...live, live.length);
  }
  const where = conds.length ? conds.join(' AND ') : '1';
  const sql = `INSERT INTO vault_objects (owner_address, resource, classification, ciphertext_b64, wrapped_dek_b64, crypto_meta, rev)
       SELECT ?, ?, ?, ?, ?, ?, 0 WHERE ${where}
       ON CONFLICT(owner_address, resource) DO UPDATE SET
         classification = excluded.classification,
         ciphertext_b64 = excluded.ciphertext_b64,
         wrapped_dek_b64 = excluded.wrapped_dek_b64,
         crypto_meta = excluded.crypto_meta,
         updated_at = CURRENT_TIMESTAMP,
         deleted_at = NULL,
         rev = vault_objects.rev + 1`;
  const res = await db.prepare(sql).bind(owner, row.resource, row.classification, row.ciphertext_b64, row.wrapped_dek_b64, row.crypto_meta, ...params).run();
  if ((res.meta?.changes ?? 0) === 0) throw new VaultRevConflictError(row.resource);
}

/** The live resources of an owner that start with `prefix` (no payloads). */
export async function liveVaultResourcesWithPrefix(db: D1Database, owner: string, prefix: string): Promise<Array<{ resource: string; updated_at: string }>> {
  const res = await db.prepare('SELECT resource, updated_at FROM vault_objects WHERE owner_address = ? AND deleted_at IS NULL AND substr(resource, 1, ?) = ?').bind(owner.toLowerCase(), prefix.length, prefix).all<{ resource: string; updated_at: string }>();
  return res.results ?? [];
}

/** The most records one page of `vaultObjectPage` returns (each with its companion). */
export const VAULT_PAGE_ROWS = 500;
const PAGE_COLUMNS = ['owner_address', 'resource', 'classification', 'ciphertext_b64', 'wrapped_dek_b64', 'crypto_meta', 'updated_at', 'deleted_at', 'rev'] as const;
/**
 * One page of an owner's live rows whose resource starts with `prefix`, as stored, in resource order, in ONE statement
 * (one round trip however many rows). With `companion`, each row comes with the row named `companion` + the same
 * suffix, read in the same statement: tombstoned or not, null when there is none. `after` is the last resource of the
 * page before; `next` is null on the last page. The key range uses the primary key, not a scan of the owner's vault.
 */
export async function vaultObjectPage(db: D1Database, owner: string, prefix: string, opts: { companion?: string; after?: string } = {}):
  Promise<{ rows: Array<{ row: VaultObjectRow; companion: VaultObjectRow | null }>; next: string | null }> {
  if (!/^[\x21-\x7d]+$/.test(prefix)) throw new Error('vault_prefix_invalid');
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  const own = PAGE_COLUMNS.map((c) => `s.${c} AS ${c}`), other = opts.companion ? PAGE_COLUMNS.map((c) => `c.${c} AS c_${c}`) : [];
  const res = await db.prepare(`SELECT ${[...own, ...other].join(', ')} FROM vault_objects s
      ${opts.companion ? 'LEFT JOIN vault_objects c ON c.owner_address = s.owner_address AND c.resource = ? || substr(s.resource, ?)' : ''}
      WHERE s.owner_address = ? AND s.resource >= ? AND s.resource < ? AND s.resource > ? AND s.deleted_at IS NULL
      ORDER BY s.resource LIMIT ?`)
    .bind(...(opts.companion ? [opts.companion, prefix.length + 1] : []), owner.toLowerCase(), prefix, end, opts.after ?? '', VAULT_PAGE_ROWS + 1)
    .all<VaultObjectRow & Record<string, unknown>>();
  const found = res.results ?? [];
  const rows = found.slice(0, VAULT_PAGE_ROWS).map((row) => ({ row: row as VaultObjectRow, companion: opts.companion && row.c_resource != null
    ? Object.fromEntries(PAGE_COLUMNS.map((c) => [c, row[`c_${c}`]])) as unknown as VaultObjectRow : null }));
  return { rows, next: found.length > VAULT_PAGE_ROWS ? rows.at(-1)!.row.resource : null };
}

/** Which of these resources hold a live row. */
export async function liveVaultResources(db: D1Database, owner: string, resources: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < resources.length; i += 50) {
    const chunk = resources.slice(i, i + 50);
    if (!chunk.length) continue;
    const res = await db.prepare(`SELECT resource FROM vault_objects WHERE owner_address = ? AND deleted_at IS NULL AND resource IN (${chunk.map(() => '?').join(',')})`).bind(owner.toLowerCase(), ...chunk).all<{ resource: string }>();
    for (const r of res.results ?? []) out.add(r.resource);
  }
  return out;
}

/** Soft-delete (tombstone) an encrypted vault object. */
export async function tombstoneVaultObjectRow(db: D1Database, owner: string, resource: string): Promise<void> {
  await db
    .prepare(
      'UPDATE vault_objects SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE owner_address = ? AND resource = ?',
    )
    .bind(owner.toLowerCase(), resource)
    .run();
}

/**
 * Remove one vault object's row for good. Unlike a tombstone, nothing of the record stays: no ciphertext, no key
 * material, no row. For records that are derived and bounded by design (the issuer's receipts of public observations
 * past their life, spec 466 L17), never for a person's own records, which are tombstoned.
 */
export async function removeVaultObjectRow(db: D1Database, owner: string, resource: string): Promise<void> {
  await db.prepare('DELETE FROM vault_objects WHERE owner_address = ? AND resource = ?').bind(owner.toLowerCase(), resource).run();
}

/** Enumerate the owner's live encrypted vault objects (no payloads). */
export async function listVaultObjectRows(
  db: D1Database,
  owner: string,
): Promise<Array<{ resource: string; classification: string; updated_at: string }>> {
  const res = await db
    .prepare(
      'SELECT resource, classification, updated_at FROM vault_objects WHERE owner_address = ? AND deleted_at IS NULL ORDER BY resource',
    )
    .bind(owner.toLowerCase())
    .all<{ resource: string; classification: string; updated_at: string }>();
  return res.results ?? [];
}

/**
 * The rows a SELECTOR matches — spec 356 §2.3, the query that runs IN the store.
 *
 * `resource IN (…)` for singletons, `resource LIKE 'prefix%'` for keyed families, `LIMIT` always. The
 * alternative — list every resource and fetch each — moves a person's whole vault to the caller to
 * answer a question about three records of it, and turns one authorization into hundreds.
 *
 * An EMPTY selector matches nothing and does not touch the database. That is deliberate: a query that
 * quietly meant "everything" when its selector failed to compile is precisely the bug this shape exists
 * to make impossible. `LIKE` needs its wildcards escaped — a resource prefix is caller-influenced, and
 * an unescaped `%` in one would silently widen the match.
 */
export async function queryVaultObjectRows(
  db: D1Database,
  owner: string,
  select: { exact?: string[]; prefixes?: string[] },
  limit = 200,
): Promise<VaultObjectRow[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [owner.toLowerCase()];
  const exact = (select.exact ?? []).filter((e) => e.length > 0);
  if (exact.length) {
    clauses.push(`resource IN (${exact.map(() => '?').join(', ')})`);
    binds.push(...exact);
  }
  for (const prefix of (select.prefixes ?? []).filter((p) => p.length > 0)) {
    clauses.push("resource LIKE ? ESCAPE '\\'");
    binds.push(`${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  if (!clauses.length) return [];
  binds.push(Math.max(1, Math.min(limit, 500)));
  const res = await db
    .prepare(
      `SELECT owner_address, resource, classification, ciphertext_b64, wrapped_dek_b64, crypto_meta, updated_at
         FROM vault_objects
        WHERE owner_address = ? AND deleted_at IS NULL AND (${clauses.join(' OR ')})
        ORDER BY resource
        LIMIT ?`,
    )
    .bind(...binds)
    .all<VaultObjectRow>();
  return res.results ?? [];
}

// ─── spec 278 P4 — per-person vault key bindings ──────────────────────────

export interface VaultKeyBindingRow {
  owner_address: string;
  server_id: string;
  vault_id: string;
  kms_key_ref: string;
  allowed_resources: string; // JSON string[]
  classification_ceiling: string;
  ops: string; // JSON ('read'|'write')[]
  expires_at: string;
  authorization_json: string; // the signed VaultKeyAuthorization delegation (JSON)
  authorization_hash: string;
  /** hashDelegation(authorization) — what the owner signed; the key revocation is recorded under (migration 0016). */
  authorization_digest: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

/** Read the live (non-revoked) vault-key binding for an owner on this server, or null. */
export async function getVaultKeyBindingRow(
  db: D1Database,
  owner: string,
  serverId: string,
): Promise<VaultKeyBindingRow | null> {
  return (
    (await db
      .prepare(
        `SELECT * FROM vault_key_bindings WHERE owner_address = ? AND server_id = ? AND revoked_at IS NULL
           AND (authorization_digest IS NULL OR authorization_digest NOT IN (SELECT auth_digest FROM vault_key_revocations))`,
      )
      .bind(owner.toLowerCase(), serverId)
      .first<VaultKeyBindingRow>()) ?? null
  );
}

/** The stored binding for an owner on this server, revoked or not (the bind route's replay checks), or null. */
export async function getAnyVaultKeyBindingRow(
  db: D1Database,
  owner: string,
  serverId: string,
): Promise<VaultKeyBindingRow | null> {
  return (
    (await db
      .prepare('SELECT * FROM vault_key_bindings WHERE owner_address = ? AND server_id = ?')
      .bind(owner.toLowerCase(), serverId)
      .first<VaultKeyBindingRow>()) ?? null
  );
}

/** Upsert a vault-key binding (created by the connected-custodian ceremony, P5) — unless its authorization's digest has
 *  been revoked. The revocation test is IN the statement, so a revoke that lands between a bind's checks and this write
 *  still wins (audit P1-3). Returns false when the digest is revoked and nothing was written. */
export async function putVaultKeyBindingRow(
  db: D1Database,
  row: Omit<VaultKeyBindingRow, 'created_at' | 'updated_at' | 'revoked_at' | 'authorization_digest'> & { authorization_digest: string },
): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO vault_key_bindings (owner_address, server_id, vault_id, kms_key_ref, allowed_resources, classification_ceiling, ops, expires_at, authorization_json, authorization_hash, authorization_digest)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM vault_key_revocations WHERE auth_digest = ?)
       ON CONFLICT(owner_address, server_id) DO UPDATE SET
         vault_id = excluded.vault_id,
         kms_key_ref = excluded.kms_key_ref,
         allowed_resources = excluded.allowed_resources,
         classification_ceiling = excluded.classification_ceiling,
         ops = excluded.ops,
         expires_at = excluded.expires_at,
         authorization_json = excluded.authorization_json,
         authorization_hash = excluded.authorization_hash,
         authorization_digest = excluded.authorization_digest,
         updated_at = CURRENT_TIMESTAMP,
         revoked_at = NULL`,
    )
    .bind(
      row.owner_address.toLowerCase(),
      row.server_id,
      row.vault_id,
      row.kms_key_ref,
      row.allowed_resources,
      row.classification_ceiling,
      row.ops,
      row.expires_at,
      row.authorization_json,
      row.authorization_hash,
      row.authorization_digest,
      row.authorization_digest,
    )
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Is this signed authorization (by digest) revoked here? */
export async function isVaultKeyAuthorizationRevoked(db: D1Database, digest: string): Promise<boolean> {
  return (await db.prepare('SELECT 1 AS r FROM vault_key_revocations WHERE auth_digest = ?').bind(digest).first<{ r: number }>()) != null;
}

/** Spend a revoke proof's nonce. False when it was already spent (a replay). */
export async function spendVaultKeyRevokeNonce(db: D1Database, owner: string, nonce: string): Promise<boolean> {
  const r = await db.prepare('INSERT OR IGNORE INTO vault_key_revoke_nonces (nonce, owner_address) VALUES (?, ?)').bind(nonce, owner.toLowerCase()).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Withdraw ONE signed authorization (the owner's revoke ceremony, audit P1-3): record its digest as revoked — after
 *  which no binding carrying it is served or written — and stamp the binding row that carries it. A binding to a
 *  different authorization (a replacement the owner bound since) is not touched. Returns whether a live binding
 *  carrying `digest` was withdrawn. */
export async function revokeVaultKeyAuthorization(
  db: D1Database,
  owner: string,
  serverId: string,
  digest: string,
  legacyAuthorizationJson: string | null,
): Promise<boolean> {
  await db.prepare('INSERT OR IGNORE INTO vault_key_revocations (auth_digest, owner_address, server_id) VALUES (?, ?, ?)').bind(digest, owner.toLowerCase(), serverId).run();
  const r = await db
    .prepare(
      `UPDATE vault_key_bindings SET revoked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, authorization_digest = ?
        WHERE owner_address = ? AND server_id = ? AND revoked_at IS NULL
          AND (authorization_digest = ? OR (authorization_digest IS NULL AND authorization_json = ?))`,
    )
    .bind(digest, owner.toLowerCase(), serverId, digest, legacyAuthorizationJson ?? '')
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

// ─── Pre-reset vault-key bindings (migration 0017) ───────────────────────────

/** Count one use of a binding that was served as LEGACY (signed under a previous contract generation). Owner and
 *  manager only — never content. */
export async function noteLegacyVaultKeyUse(db: D1Database, owner: string, serverId: string, legacyManager: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO vault_key_legacy_uses (owner_address, server_id, legacy_manager, uses) VALUES (?, ?, ?, 1)
       ON CONFLICT(owner_address, server_id) DO UPDATE SET uses = uses + 1, legacy_manager = excluded.legacy_manager, last_used_at = CURRENT_TIMESTAMP`,
    )
    .bind(owner.toLowerCase(), serverId, legacyManager.toLowerCase())
    .run();
}

/** What the health output says about pre-reset bindings on this server: live bindings whose authorization names a
 *  delegate other than this vault's key (bind refuses that today, so each predates the current generation) — split by
 *  whether their stored term has run out — and how many owners/uses were served as legacy. */
export async function legacyVaultKeyCounts(
  db: D1Database,
  serverId: string,
  serverKey: string,
): Promise<{ awaitingRebind: number; awaitingRebindExpired: number; servedOwners: number; servedUses: number }> {
  const nowIso = new Date().toISOString();
  const rows = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN expires_at >= ? THEN 1 ELSE 0 END) AS live,
         SUM(CASE WHEN expires_at <  ? THEN 1 ELSE 0 END) AS expired
         FROM vault_key_bindings
        WHERE server_id = ? AND revoked_at IS NULL AND lower(json_extract(authorization_json, '$.delegate')) != ?`,
    )
    .bind(nowIso, nowIso, serverId, serverKey.toLowerCase())
    .first<{ live: number | null; expired: number | null }>();
  const used = await db
    .prepare(
      `SELECT COUNT(*) AS owners, COALESCE(SUM(u.uses), 0) AS uses
         FROM vault_key_legacy_uses u
         JOIN vault_key_bindings b ON b.owner_address = u.owner_address AND b.server_id = u.server_id
        WHERE u.server_id = ? AND b.revoked_at IS NULL AND lower(json_extract(b.authorization_json, '$.delegate')) != ?`,
    )
    .bind(serverId, serverKey.toLowerCase())
    .first<{ owners: number; uses: number }>();
  return {
    awaitingRebind: Number(rows?.live ?? 0),
    awaitingRebindExpired: Number(rows?.expired ?? 0),
    servedOwners: Number(used?.owners ?? 0),
    servedUses: Number(used?.uses ?? 0),
  };
}

// ─── Durable signature-verdict cache (migration 0012) ────────────────────────
// Cross-isolate cache of POSITIVE + deployed delegation signature verdicts. It removes the per-op ERC-1271 RPC that made
// valid vault reads intermittently flake.
//
// A VERDICT EXPIRES (spec 447 §3.5; GC's upgrade rehearsal, 2026-11-30). This cache used to be kept forever, on the
// premise that "a valid signature over a fixed digest is immutable". That holds for an EOA, not for a smart account:
// once a custodian is RETIRED, the account's ERC-1271 stops accepting that custodian's signatures (and its approved
// hashes are keyed by the custody epoch), so a forever-cached "valid" kept a delegation signed by a retired credential
// working here indefinitely. A verdict is now trusted for SIG_VERDICT_TTL_SECONDS after it was verified, then re-verified
// on chain; a fresh verification refreshes it. Delegation-manager changes need no key change: the digest is EIP-712 over
// the manager's own domain, so a delegation signed for another manager is a different digest and misses.
// Revocation is checked live elsewhere, as before.

/** How long a positive verdict is trusted before the chain is asked again (bounds a retired credential's afterlife). */
export const SIG_VERDICT_TTL_SECONDS = 15 * 60;

/** True if this exact (signer, digest, signature) was verified valid+deployed on-chain within the TTL. */
export async function hasSigVerdict(db: D1Database, verdictKey: string, ttlSeconds: number = SIG_VERDICT_TTL_SECONDS): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM delegation_sig_verdicts WHERE verdict_key = ? AND verified_at >= datetime('now', ?)")
    .bind(verdictKey, `-${Math.max(0, Math.floor(ttlSeconds))} seconds`)
    .first<{ ok: number }>();
  return row != null;
}

/** Record a positive+deployed verdict, stamping (or re-stamping) when it was verified. Best-effort. */
export async function putSigVerdict(db: D1Database, verdictKey: string, chainId: number): Promise<void> {
  await db
    .prepare('INSERT INTO delegation_sig_verdicts (verdict_key, chain_id, verified_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(verdict_key) DO UPDATE SET verified_at = CURRENT_TIMESTAMP, chain_id = excluded.chain_id')
    .bind(verdictKey, chainId)
    .run();
}
