# Audit / forensics trail — developer guide

This guide walks through adopting agenticprimitives' append-only audit trail in your own MCP server (or A2A worker, or any consumer of the platform's primitives). It pairs with [spec 206](../../../../specs/206-audit.md), which is the architect's design doc.

The canonical implementation lives in this app (`apps/vault/`) — `composeSinks(console, d1)` with a PII guardrail wrapped around the D1 sink, correlation-stitched across the a2a → mcp service boundary. You can run the demo, hit `/tools/get_profile`, then `wrangler d1 execute demo-mcp --remote --command "SELECT … FROM audit_events"` to see the trail.

## What you get

Every authority-bearing operation in the platform writes a structured audit row:

| Emitting package | Actions | Where |
| --- | --- | --- |
| `delegation` | `delegation.mint`, `delegation.verify.{accept,reject}` | All flows |
| `key-custody` | `key-custody.sign` (Local + GCP signers) | Signer ops |
| `mcp-runtime` | `mcp-runtime.with-delegation.{accept,reject}`, `mcp-runtime.service-mac.{accept,reject}` | MCP route entry |

Rows are correlation-stitched: demo-a2a generates an `X-Correlation-Id` per request, propagates it via header, demo-mcp threads it into every event written for that request. Querying by `correlation_id` reconstructs the full request path across both workers.

## Doctrine in 30 seconds

- **Append-only by interface.** The `AuditSink` interface has `write` only — no `delete` / `update`. Persistent sinks (D1, Postgres, etc.) enforce this at the schema level.
- **Fail-soft for the trail, fail-closed for the decision.** Emit failures NEVER throw to the caller. The decision itself is the security boundary, not the audit row.
- **No secret material in events.** Emitters MUST hash or omit raw secrets. The PII guardrail sink (`createPiiGuardrailSink`) is defense-in-depth, not a substitute for emitter discipline.
- **Correlation IDs are caller-supplied.** The package never generates correlation IDs on emit; consumers thread `X-Correlation-Id` request-to-emit.

## Setting up audit in your app

Five minutes, three steps. Patterns lifted directly from `apps/vault/src/index.ts`.

### 1. Compose your sinks

```ts
import {
  createConsoleAuditSink,
  createPiiGuardrailSink,
  composeSinks,
  type AuditSink,
} from '@agenticprimitives/audit';
import { createD1AuditSink } from './db';

function buildAuditSink(env: Env): AuditSink {
  return composeSinks(
    // Console for ops debugging via `wrangler tail`. Raw, unredacted —
    // log lines roll off.
    createConsoleAuditSink({ prefix: '[AUDIT mcp]' }),
    // Durable forensics sink, PII-guardrail-wrapped. D1 rows are forever
    // so a sloppy emit would otherwise poison the trail permanently.
    createPiiGuardrailSink(createD1AuditSink(env.DB), {
      mode: 'redact',
      onDetect: ({ event, findings }) => {
        console.warn(
          `[AUDIT] PII guardrail flagged event ${event.id}:`,
          findings.map((f) => `${f.path}=${f.reason}`).join(', '),
        );
      },
    }),
  );
}
```

### 2. Thread the sink into the verifier

```ts
import { withDelegation } from '@agenticprimitives/mcp-runtime';
import { getCorrelationId } from './helpers';

app.post('/tools/get_profile', async (c) => {
  const handler = withDelegation(
    baseConfig(c.env),
    async ({ principal }) => /* tool logic */,
    {
      toolName: 'get_profile',
      classification: GET_PROFILE_CLASSIFICATION,
      auditSink: buildAuditSink(c.env),
      correlationId: getCorrelationId(c),
    },
  );
  // ...
});
```

### 3. Extract the correlation ID

```ts
// Prefer X-Correlation-Id from the upstream caller; fall back to cf-ray
// for external clients that don't set it.
function getCorrelationId(c: Context): string | undefined {
  return c.req.header('X-Correlation-Id') ?? c.req.header('cf-ray') ?? undefined;
}
```

## D1 schema (if you want a durable sink)

```sql
CREATE TABLE IF NOT EXISTS audit_events (
  id              TEXT PRIMARY KEY,
  timestamp       TEXT NOT NULL,
  action          TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('success', 'denied', 'error')),
  correlation_id  TEXT,
  actor_type      TEXT,
  actor_id        TEXT,
  subject_type    TEXT,
  subject_id      TEXT,
  reason          TEXT,
  audience        TEXT,
  chain_id        INTEGER,
  digest          TEXT,
  context_json    TEXT
);
CREATE INDEX idx_audit_events_timestamp ON audit_events(timestamp DESC);
CREATE INDEX idx_audit_events_correlation ON audit_events(correlation_id);
CREATE INDEX idx_audit_events_action_outcome ON audit_events(action, outcome);
```

The schema mirrors the `AuditEvent` shape from `@agenticprimitives/audit`. Append-only is a convention enforced by your `createD1AuditSink` implementation — no `UPDATE` or `DELETE` statements in the request path. The one deleter is the retention job below, which deletes only rows it has already archived and read back.

## Querying the trail

D1 holds the last 30 days (the estate's declared window); older events are in the R2 archive (see Retention below).

```bash
# Latest activity, correlation-stitched
wrangler d1 execute demo-mcp --env production --remote --command "
  SELECT timestamp, action, correlation_id, actor_id, subject_id
  FROM audit_events
  ORDER BY timestamp DESC
  LIMIT 20
"

# Reconstruct one request flow across services
wrangler d1 execute demo-mcp --env production --remote --command "
  SELECT timestamp, action, outcome, actor_id, subject_id, reason
  FROM audit_events
  WHERE correlation_id = 'a931b2d0-2356-…'
  ORDER BY timestamp
"

# Per-primitive accept rate (anomaly detection)
wrangler d1 execute demo-mcp --env production --remote --command "
  SELECT action,
         SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) as accepts,
         COUNT(*) as total
  FROM audit_events
  WHERE timestamp > '2026-05-01'
  GROUP BY action
"
```

## Retention: D1 keeps 30 days, R2 keeps the rest

`audit_events` is append-only, so on its own it fills the database (2026-12-03: faithnet's vault D1 reached the 10 GB cap on 9.6M rows, and because the audit sink fails hard, every vault operation was denied). The vault's **hourly cron** (`src/audit-retention.ts`, `runAuditRetention`) now archives rows older than the retention window to R2 and only then deletes them. Every estate declares its bucket in `estates/<id>.estate.json` (`auditArchive.bucket`, conventionally `<id>-vault-audit-archive`; optional `retentionDays`, default 30, minimum 7 enforced in code). An estate with no bucket never prunes; `check:estate-shape` fails a production estate without one.

The order is the safety: archive, **read every part back from R2** (stored sha256, uncompressed sha256, row count), write a manifest and read it back, then delete only the **archived row ids** (the `id` keys read from the verified part, never a rowid range, because rowids restart when the table empties), up to 1,250 per statement. Each delete must match its preflight count. D1 overload retries wait 11 and then 22 seconds so the ten-second work window can clear. R2 unreachable, a digest mismatch or a missing binding deletes nothing and logs `vault.audit-retention.*` at error level. A run that dies after writing and before deleting is finished by the next run from the same manifest (it re-verifies from R2; it never writes a second copy). A run archives at most 8 parts (up to 200,000 rows); the next hourly run continues.

Look at it on `/health` (unauthenticated, so it serves the last run's stored summary: no D1 read, one R2 read per 5 minutes per isolate): `auditRetention.size` (bytes as the last run saw them, percent of 10 GB, `level` ok / warn above 70% / error above 90%), `auditRetention.lastRun` (time, outcome, rows archived and deleted, manifest key) and `auditRetention.stale` (true when the last finished run is older than 2 hours, or none exists: a run killed before it finished leaves an old summary). The size is the D1 result meta `size_after` of a trivial read; if D1 returns none, `level` is `unreadable` and an error is logged.

### Archive layout (bucket has a lock rule on prefix `audit_events/`: objects are added, never overwritten)

```
audit_events/parts/<run date>/rowid-<first 10d>-<last 10d>.ndjson.gz   # gzip NDJSON, one row per line, keys in column order, rowid first
audit_events/manifests/cutoff-<cutoff, ':' -> '-'>.json                # one per run
audit_events/chain/next-of-<sha256 of the previous manifest>[.n].json  # create-only claim on the next slot of the chain
retention-status/last-run.json                                         # outside the lock; overwritten each run; what /health reads
```

A manifest names `cutoff`, `totalRows`, `firstRowid`/`lastRowid`, per-day counts, the table definition, and for each part its key, first/last rowid, row count, first/last timestamp, bytes and the sha256 of the uncompressed and the stored bytes. `previousManifest` is `{ key, sha256 }` of the manifest before it (sha256 of that object's bytes); the first of a bucket says `previousManifest: null` and `sequence.first: true`. Faithnet's chain starts at the manual archive `cutoff-2026-11-03T22-15-00.000Z.json` (sha256 `e15c7ef4ef32f34287a33764ee63c93dc566da27c87957d6e00895ce6cb406c1`).

**One chain, even with overlapping runs.** Before writing a manifest a run takes a create-only claim `audit_events/chain/next-of-<previous manifest sha256>.json` (the bucket's lock rule allows adding, never overwriting); a run that finds the slot claimed (by a manifest that landed, or by a claim under 30 minutes old) ends `deferred` and deletes nothing. A claim whose manifest never landed goes stale after 30 minutes and the next slot (`.2`, `.3`, ...) is taken. The head is re-listed just before the manifest put.

**Changing the window.** Lowering `retentionDays` simply archives more at the next run. *Raising* it puts the new cutoff earlier than the chain head's: while no row is old enough, nothing happens; as soon as an old row exists the run refuses (`new cutoff ... is earlier than the chain head`, outcome `failed`, nothing deleted) because a manifest that sorts before the head would break resume. After a raise, expect that refusal once the window has caught up, and ask an operator to start the sequence deliberately.

### Query events older than the window

```bash
B=faithnet-vault-audit-archive
# which parts cover a day? (the manifests' perDayCounts and parts[].firstTimestamp/lastTimestamp say)
wrangler r2 object get $B/audit_events/manifests/cutoff-2026-11-03T22-15-00.000Z.json --remote --pipe | jq '.parts[] | {key, firstTimestamp, lastTimestamp, rowCount}'
# read one part and filter (a correlation id, an action, an actor)
wrangler r2 object get $B/audit_events/parts/2026-12-03/rowid-0000000001-0000100000.ndjson.gz --remote --pipe \
  | gunzip | jq -c 'select(.correlation_id == "a931b2d0-2356-…")'
```

For a wide question, download the parts the manifests name and load them into sqlite (`.mode json`/`jq -s`); the manifest's `schema` is the CREATE TABLE.

### Verify the manifest chain

1. List `audit_events/manifests/` in order (names sort by cutoff). The first has `previousManifest: null`.
2. For each later manifest M: `sha256sum` of the previous manifest's object must equal `M.previousManifest.sha256`, and `M.previousManifest.key` must be that object.
3. For each part: `sha256sum` of the stored object equals `sha256Stored`; `gunzip | sha256sum` equals `sha256Uncompressed`; `gunzip | wc -l` equals `rowCount`. `sha256(JSON.stringify(parts))` equals `partsDigest.value`.
4. Rowid ranges across the chain do not overlap, and `chainJoin.lastArchivedRow` / `firstRowAfter` re-join the sequence. (`audit_events` has no hash chain of its own; the order is rowid.)

## PII guardrail behavior

When the guardrail catches a likely-secret value (long hex > 80 chars, JWT-shaped strings, PEM blocks, `private_key` / `client_secret` substrings) in a non-allowlisted position, it:

- In `mode: 'redact'` (default): replaces the field with `<redacted:<reason>:<preview>>`, forwards the sanitized event to the inner sink, calls `onDetect`.
- In `mode: 'drop'`: doesn't forward at all. Strictest.
- In `mode: 'warn'`: forwards unchanged. Use during roll-out to see what would be redacted.

Allowlisted context keys (hex passes through unchanged): `signerAddress`, `address`, `paymaster`, `entryPoint`, `keyId`, `nonceHash`, `sessionHash`, `digest`, `txHash`, `blockHash`, `jti`, `eventId`.

## What this guide doesn't cover

- **Cross-app destination unification** — demo-a2a is still console-only (no D1 binding). Spec 206 § 11 open question.
- **Identity-auth caller-emit pattern** — `identity-auth` itself is forbidden from importing `audit` per the dep doctrine; the consuming app emits at call sites. Demo doesn't exercise this yet.
- **Cloud Logging / Splunk / Datadog sinks** — straightforward to implement on top of `AuditSink`; not shipped.

## Related capabilities

- **Multi-sig + threshold policy** — when you ship multi-sig in your app, the same correlation IDs stitch threshold-approval flows. See [`apps/demo-web-pro/docs/multi-sig/guide.md`](../../../demo-web-pro/docs/multi-sig/guide.md).
