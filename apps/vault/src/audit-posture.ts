// AIMS M16 (spec 450 §9.1) — EVERY VAULT AUDIT EVENT CARRIES ITS POSTURE: the chain reads the request it belongs to
// rested on. Built ONLY from the observations the vault already makes (no new chain read):
//   - the delegation verifier's three readers (`vaultChainReaders`: revocation, session acceptance, the delegator's
//     signature through the estate observation cache);
//   - the vault-key authorization verdict (`vault-key.ts`): a live chain read, or a verdict served from D1 (B3).
// A request-scoped collector (AsyncLocalStorage; concurrent requests never share one) is entered by a middleware,
// filled by the readers as they answer, and read by the audit sinks when an event is written.
//
// THE SHAPE (flat, hashable — the runtime's `decisionPosture` convention): `scope` (request | no-request), `basis`
// (chain-reads | none), `observations` (n), `chainId` and `source` (once, when every read shares it; else per read), and
// per read `o<i>.kind`, `o<i>.block`,
// `o<i>.at` (ms), `o<i>.answer`, plus for a signature read `o<i>.derivation` (chain | derived — served by the cache) and
// `o<i>.custodyEpoch`. COMPACT on purpose: faithnet's vault D1 is at its 10 GB cap. Dropped: blockHash (an auditor
// re-reads it from chainId + block), subject and digest (the event's own subject / the request's token name them).
// At most MAX_OBSERVATIONS reads are listed; `observations` is the true count and `truncated` says when the list stops.
//
// STORAGE (deploy-safe): inside the existing `context_json` column under the reserved key `posture` (db.ts). A new
// column would need a migration applied BEFORE the code, or every REQUIRED event (and so every decrypt) fails closed.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AuditEvent, AuditSink } from '@agenticprimitives/audit';

export type Posture = Record<string, string | number | boolean | null>;

/** The reserved `context_json` key a stored posture lives under. No emitter may use it for anything else. */
export const POSTURE_CONTEXT_KEY = 'posture';
export const MAX_OBSERVATIONS = 6;

export interface PostureObservation {
  kind: 'revocation' | 'acceptance' | 'signature' | 'vault-key-authorization';
  chainId?: number | null;
  block?: bigint | number | string | null;
  source: string;
  at?: number | null;
  answer: boolean | null;
  derivation?: string | null;
  custodyEpoch?: bigint | string | null;
}

interface Collector { obs: PostureObservation[]; lastFull?: string }
const als = new AsyncLocalStorage<Collector>();

/** Run `fn` with a fresh collector (the request scope). */
export function withPostureScope<T>(fn: () => Promise<T>): Promise<T> {
  return als.run({ obs: [] } as Collector, fn);
}

/** Record one observation in the current request's collector. Outside a request: nothing (said in the posture). */
export function noteObservation(o: PostureObservation): void {
  als.getStore()?.obs.push(o);
}

/** Map a chain-state evidence / observation (`blockNumber`, `observedAt`, …) into a posture observation. */
export function fromEvidence(kind: PostureObservation['kind'], answer: boolean | null, ev: unknown): PostureObservation {
  const e = (ev ?? {}) as { chainId?: number; blockNumber?: bigint | number; source?: string; observedAt?: number; derivation?: string; custodyEpoch?: bigint | null };
  return {
    kind, answer, chainId: typeof e.chainId === 'number' ? e.chainId : null,
    block: e.blockNumber ?? null, source: String(e.source ?? 'unknown'), at: typeof e.observedAt === 'number' ? e.observedAt : null,
    ...(e.derivation !== undefined ? { derivation: e.derivation } : {}),
    ...(e.custodyEpoch !== undefined ? { custodyEpoch: e.custodyEpoch } : {}),
  };
}

/** The current posture: what this request's chain reads were, or that the event was written outside a request. */
export function currentPosture(): Posture {
  const c = als.getStore();
  if (!c) return { scope: 'no-request', basis: 'none', observations: 0 };
  const out: Posture = { scope: 'request', basis: c.obs.length ? 'chain-reads' : 'none', observations: c.obs.length };
  const chains = new Set(c.obs.map((o) => o.chainId).filter((x): x is number => typeof x === 'number'));
  if (chains.size === 1) out.chainId = [...chains][0]!;
  const sources = new Set(c.obs.map((o) => o.source));
  if (sources.size === 1) out.source = [...sources][0]!;
  c.obs.slice(0, MAX_OBSERVATIONS).forEach((o, i) => {
    const p = `o${i}.`;
    out[`${p}kind`] = o.kind;
    if (o.block !== null && o.block !== undefined) out[`${p}block`] = String(o.block);
    if (sources.size > 1) out[`${p}source`] = o.source;
    if (typeof o.at === 'number') out[`${p}at`] = o.at;
    out[`${p}answer`] = o.answer;
    if (chains.size > 1 && typeof o.chainId === 'number') out[`${p}chainId`] = o.chainId;
    if (o.derivation) out[`${p}derivation`] = o.derivation;
    if (o.custodyEpoch !== null && o.custodyEpoch !== undefined) out[`${p}custodyEpoch`] = String(o.custodyEpoch);
  });
  if (c.obs.length > MAX_OBSERVATIONS) out.truncated = true;
  return out;
}

/** The first 32 hex of sha256 over the posture's canonical JSON — what a compact row cites (review F2). */
export async function postureDigest(p: Posture): Promise<string> {
  const keys = Object.keys(p).sort();
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(keys.map((k) => [k, p[k]]))));
  return [...new Uint8Array(d)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stamp the current posture on every event written through `inner` (an event that already carries one keeps it).
 *  REVIEW F2 (2026-12-04) — the FULL posture is written once per request per observation set: on the first row written
 *  after those reads, which is the row of the decision they were made for. Every later row of the same request whose
 *  reads have not changed carries `{scope, basis, observations, postureRef, full: false}` only — `postureRef` names the full posture on
 *  that earlier row (faithnet's vault D1 is at its cap; a call writes 3–4 rows that would repeat it). A new read in the
 *  same request makes the next row full again. Outside a request, and with no reads, the posture is already compact. */
export function withPosture<S extends AuditSink>(inner: S): S {
  return {
    ...inner,
    async write(event: AuditEvent) {
      if (event.posture) return inner.write(event);
      const p = currentPosture();
      const c = als.getStore();
      if (!c || !(Number(p.observations) > 0)) return inner.write({ ...event, posture: p });
      const digest = await postureDigest(p);
      if (c.lastFull === digest) return inner.write({ ...event, posture: { scope: p.scope!, basis: p.basis!, observations: p.observations!, postureRef: digest, full: false } });
      c.lastFull = digest;
      return inner.write({ ...event, posture: { ...p, postureRef: digest } });
    },
  } as S;
}

/** The `context_json` a stored row carries: the event's flat context plus its posture under the reserved key. */
export function contextJsonOf(event: AuditEvent): string | null {
  if (!event.context && !event.posture) return null;
  return JSON.stringify(event.posture ? { ...(event.context ?? {}), [POSTURE_CONTEXT_KEY]: event.posture } : event.context);
}

// ── /health: is posture being written? (counts and key names only — never a value, never a row) ─────────────────────
export const POSTURE_HEALTH_ROWS = 50;
const POSTURE_HEALTH_CACHE_MS = 60_000;
let postureHealthCache: { at: number; value: Record<string, unknown> } | null = null;
export const resetPostureHealthCache = (): void => { postureHealthCache = null; };

/** Over the newest POSTURE_HEALTH_ROWS audit rows: how many carry a posture, how many rested on a chain read, the newest
 *  row's time ROUNDED TO THE HOUR (review F8: the exact time told the public when the estate was last used), and the posture KEY NAMES seen (`o<i>.` folded to `o*.`). One indexed read, at most once a minute per
 *  isolate (the route is public). A live gate reads M16 here without any credential. */
export async function postureHealth(db: D1Database | undefined, nowMs: number = Date.now()): Promise<Record<string, unknown>> {
  if (postureHealthCache && nowMs - postureHealthCache.at < POSTURE_HEALTH_CACHE_MS) return postureHealthCache.value;
  let value: Record<string, unknown>;
  if (!db) value = { rows: 0, error: 'no audit database bound' };
  else {
    try {
      const res = await db.prepare(`SELECT timestamp, context_json FROM audit_events ORDER BY timestamp DESC LIMIT ${POSTURE_HEALTH_ROWS}`).all<{ timestamp: string; context_json: string | null }>();
      const rows = res.results ?? [];
      let withPostureN = 0, withObservations = 0, outsideRequest = 0;
      const keys = new Set<string>();
      for (const r of rows) {
        let p: Record<string, unknown> | undefined;
        try { p = r.context_json ? (JSON.parse(r.context_json) as Record<string, unknown>)[POSTURE_CONTEXT_KEY] as Record<string, unknown> | undefined : undefined; } catch { p = undefined; }
        if (!p || typeof p !== 'object') continue;
        withPostureN++;
        if (Number(p.observations) > 0) withObservations++;
        if (p.scope === 'no-request') outsideRequest++;
        for (const k of Object.keys(p)) keys.add(k.replace(/^o\d+\./, 'o*.'));
      }
      value = { rows: rows.length, withPosture: withPostureN, withObservations, outsideRequest, newestHour: rows[0]?.timestamp ? `${String(rows[0].timestamp).slice(0, 13)}:00Z` : null, keys: [...keys].sort() };
    } catch (e) {
      value = { rows: 0, error: (e instanceof Error ? e.message : String(e)).slice(0, 120) };
    }
  }
  postureHealthCache = { at: nowMs, value };
  return value;
}
