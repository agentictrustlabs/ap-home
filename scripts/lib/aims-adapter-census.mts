// THE ADAPTER CENSUS JUDGE — spec 450 §2 condition 6 (`missing-adapter`) and M17 (§12, W5). Pure: the gate
// (scripts/verify-aims-adapter-census.mts) reads the live runtime and the pinned files and hands them here; the unit
// twins (scripts/aims-adapter-census.test.mts) hand it the same shapes with one fact broken.
//
// Condition 6 — what the runtime's playbooks load without an adapter declaration. The runtime publishes its census on
// `/health.playbooks`: the `missingAdapter` policy its loader and its offer run under, and the pinned definitions (key +
// digest), which are the whole set a playbook may load (`isApproved`; the current default is followed only when pinned).
// The judge does NOT take the runtime's word for any definition: each pinned digest must match a committed snapshot
// (`.agentic/definitions/**`) whose own digest it recomputes, and it validates that snapshot with the published
// `validateAgentHarnessDefinition`, the loader's own test. It is stricter than the loader on purpose:
//   · the policy must be 'refuse' (under the dated 'report' policy an act without an adapter is offered);
//   · every pinned definition must declare every act's adapter — under 'refuse' one that does not is refused and its
//     agent runs bare, which is not "conformant", so it is named, never read as a pass.
// The census value (`missingAdapters`) is every act a pinned definition carries without an adapter, sorted, distinct.
//
// M17 — each adapter's standards-lock entry names the security BCP it follows. Judged by Ring 0's
// `aimsAdapterSecurity` over the lock this repository PINS (the bytes registry-kit ships), injected by the gate. A pinned
// registry-kit without that judge is a failure, never a skip.

export type MissingAdapterPolicy = 'refuse' | 'report';

export interface PlaybookCensusV1 {
  missingAdapter: string;
  pinned: Array<{ key: string; digest: string }>;
}

export interface SnapshotV1 {
  /** Where it was read (`.agentic/definitions/<ctx>/<archetype>.json`). */
  file: string;
  definition: unknown;
}

export interface CensusDeps {
  /** `definitionDigest` from the pinned capability-claims. */
  digestOf: (definition: unknown) => string;
  /** `validateAgentHarnessDefinition` from the pinned capability-claims. */
  validate: (definition: unknown) => { ok: boolean; errors: string[]; findings?: Array<{ code: string; capability: string }> };
}

export interface CensusDefinitionV1 {
  key: string;
  digest: string;
  snapshot: string | null;
  missing: string[];
}

export interface CensusVerdictV1 {
  ok: boolean;
  failures: string[];
  policy: string | null;
  definitions: CensusDefinitionV1[];
  /** Every act a pinned definition carries without an adapter (sorted, distinct). Meaningful only when every pinned
   *  digest was censused (no failure other than the policy and the list itself). */
  missingAdapters: string[];
}

const DIGEST = /^0x[0-9a-f]{64}$/;

/** Judge the runtime's published census against the committed snapshots. */
export function judgeAdapterCensus(census: unknown, snapshots: SnapshotV1[], deps: CensusDeps): CensusVerdictV1 {
  const failures: string[] = [];
  const c = census as Partial<PlaybookCensusV1> | null | undefined;
  if (!c || typeof c !== 'object') {
    return { ok: false, failures: ['the runtime publishes no playbook census (/health.playbooks): a runtime built before the census, or none at all'], policy: null, definitions: [], missingAdapters: [] };
  }
  const policy = typeof c.missingAdapter === 'string' ? c.missingAdapter : null;
  if (policy !== 'refuse') failures.push(`the runtime loads playbooks under missingAdapter ${JSON.stringify(policy)}, not 'refuse' (an act without an adapter is offered)`);
  const pinned = Array.isArray(c.pinned) ? c.pinned : [];
  if (pinned.length === 0) failures.push('the census names no pinned definition: nothing to census is not a census');
  // Index the snapshots by the digest RECOMPUTED here, never by a digest a file claims.
  const byDigest = new Map<string, SnapshotV1>();
  for (const s of snapshots) {
    let d = '';
    try { d = String(deps.digestOf(s.definition)).toLowerCase(); } catch { continue; }
    if (DIGEST.test(d) && !byDigest.has(d)) byDigest.set(d, s);
  }
  const definitions: CensusDefinitionV1[] = [];
  const missingAll = new Set<string>();
  for (const p of pinned) {
    const key = typeof p?.key === 'string' ? p.key : '';
    const digest = typeof p?.digest === 'string' ? p.digest.toLowerCase() : '';
    if (!key || !DIGEST.test(digest)) { failures.push(`a census entry is not { key, digest }: ${JSON.stringify(p).slice(0, 120)}`); continue; }
    const snap = byDigest.get(digest);
    if (!snap) {
      failures.push(`${key} ${digest.slice(0, 10)}…: no committed snapshot digests to it — what the runtime would load cannot be censused`);
      definitions.push({ key, digest, snapshot: null, missing: [] });
      continue;
    }
    const v = deps.validate(snap.definition);
    if (!v.ok) failures.push(`${key} ${digest.slice(0, 10)}…: the snapshot does not validate (${v.errors.slice(0, 2).join('; ')})`);
    const missing = [...new Set((v.findings ?? []).filter((f) => f.code === 'adapter-missing').map((f) => f.capability))].sort();
    for (const m of missing) missingAll.add(m);
    if (missing.length) failures.push(`${key} ${digest.slice(0, 10)}…: ${missing.length} act(s) without an adapter (${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ', …' : ''})`);
    definitions.push({ key, digest, snapshot: snap.file, missing });
  }
  return { ok: failures.length === 0, failures, policy, definitions, missingAdapters: [...missingAll].sort() };
}

export interface AdapterSecurityVerdictV1 {
  ok: boolean;
  failures: string[];
  adapters: Array<{ adapter: string; standards: string[]; bcps: string[] }>;
}

type AdapterSecurityJudge = (lock: unknown) => { ok: boolean; findings: string[]; adapters: Array<{ adapter: string; standards: Array<{ key: string }>; bcps: Array<{ key: string }> }> };

/** M17 over the pinned lock, by Ring 0's judge. No judge (a registry-kit that predates it) fails. */
export function judgeAdapterSecurity(lock: unknown, judge: AdapterSecurityJudge | undefined): AdapterSecurityVerdictV1 {
  if (typeof judge !== 'function') {
    return { ok: false, failures: ['the pinned @agenticprimitives/registry-kit has no aimsAdapterSecurity (M17 judge): pin a release that carries the adapter lock entries'], adapters: [] };
  }
  const r = judge(lock);
  return {
    ok: r.ok === true && r.findings.length === 0,
    failures: [...r.findings],
    adapters: (r.adapters ?? []).map((a) => ({ adapter: a.adapter, standards: a.standards.map((s) => s.key), bcps: a.bcps.map((b) => b.key) })),
  };
}

/** What the gate writes and the statement reads (`aims-statement.mts --census`). */
export interface AdapterCensusReportV1 {
  kind: 'ap.aims-adapter-census.v1';
  /** The estate declaration's id and the runtime the census was read from. */
  estate: string;
  runtime: string;
  at: string;
  /** green = the census ran to completion over every pinned definition, the policy is 'refuse', the list is empty, M17
   *  holds, and every twin was refused. */
  result: 'green' | 'red';
  policy: string | null;
  missingAdapters: string[];
  definitions: CensusDefinitionV1[];
  adapterSecurity: AdapterSecurityVerdictV1;
  twins: Array<{ name: string; refused: boolean }>;
  failures: string[];
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Is this a green census of THIS estate, no older than `maxAgeMs` at `now`? Answers why not, or null. */
export function censusUnusable(r: unknown, o: { estate: string; runtime: string; now: string; maxAgeMs: number }): string | null {
  const c = r as Partial<AdapterCensusReportV1> | null;
  if (!c || typeof c !== 'object' || c.kind !== 'ap.aims-adapter-census.v1') return 'not an adapter census report';
  if (c.estate !== o.estate || String(c.runtime ?? '').replace(/\/+$/, '') !== o.runtime.replace(/\/+$/, '')) return `a census of ${c.estate} at ${c.runtime}, not of ${o.estate} at ${o.runtime}`;
  if (typeof c.at !== 'string' || !ISO.test(c.at)) return 'the census names no time';
  const age = Date.parse(o.now) - Date.parse(c.at);
  if (age < -60_000) return `the census is dated in the future (${c.at})`;
  if (age > o.maxAgeMs) return `the census is older than ${Math.round(o.maxAgeMs / 86_400_000)} days (${c.at})`;
  if (c.result !== 'green') return `the census is red: ${(c.failures ?? []).slice(0, 3).join('; ')}`;
  if (c.policy !== 'refuse' || !Array.isArray(c.missingAdapters) || c.missingAdapters.some((x) => typeof x !== 'string')) return 'a green census names the refuse policy and a list of capabilities';
  if (!Array.isArray(c.twins) || c.twins.length === 0 || c.twins.some((t) => t?.refused !== true)) return 'a green census carries its twins, each refused';
  return null;
}
