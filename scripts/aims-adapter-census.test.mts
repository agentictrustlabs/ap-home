// Spec 450 condition 6 / M17 — the adapter-census judge over the REAL pinned snapshots (.agentic/definitions) and the
// pinned capability-claims validator. Run: pnpm exec tsx --test scripts/aims-adapter-census.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { definitionDigest, validateAgentHarnessDefinition } from '@agenticprimitives/capability-claims';
import { judgeAdapterCensus, judgeAdapterSecurity, censusUnusable, type SnapshotV1, type AdapterCensusReportV1 } from './lib/aims-adapter-census.mts';
import { readSnapshots } from './verify-aims-adapter-census.mts';

const ROOT = new URL('..', import.meta.url).pathname;
const lock = JSON.parse(readFileSync(new URL('../agentic.lock.json', import.meta.url), 'utf8')) as { definitions: Record<string, { digest: string }> };
const deps = {
  digestOf: (d: unknown) => definitionDigest(d as never),
  validate: (d: unknown) => validateAgentHarnessDefinition(d) as { ok: boolean; errors: string[]; findings?: Array<{ code: string; capability: string; path: string }> },
};
const snapshots = readSnapshots(ROOT);
const pinned = () => Object.entries(lock.definitions).map(([key, p]) => ({ key, digest: p.digest }));

/** The same snapshot with every act the validator flags given an honest-uncertain adapter — what the recompiled
 *  corpus serves once the ~/skills declarations are republished (shape only; the values are the validator's). */
function withAdapters(def: unknown): unknown {
  const d = structuredClone(def) as { tools: Array<Record<string, unknown>> };
  for (const f of deps.validate(d).findings ?? []) {
    const i = /^\$\.tools\[(\d+)\]\.adapter$/.exec((f as { path: string }).path)?.[1];
    if (i !== undefined) d.tools[Number(i)]!.adapter = { verificationWindow: 'unbounded', retry: 'never', cancellation: 'none' };
  }
  return d;
}
const repinned = (): { snaps: SnapshotV1[]; pins: Array<{ key: string; digest: string }> } => {
  const snaps = snapshots.map((s) => ({ file: `${s.file}#recompiled`, definition: withAdapters(s.definition) }));
  return { snaps, pins: snaps.map((s, i) => ({ key: pinned()[i]?.key ?? s.file, digest: deps.digestOf(s.definition) })) };
};

test('every pinned digest has a committed snapshot (the census can read what the runtime would load)', () => {
  assert.equal(snapshots.length, pinned().length);
  for (const p of pinned()) assert.ok(snapshots.some((s) => deps.digestOf(s.definition) === p.digest), p.key);
});

test("TODAY'S TRUTH: the pinned snapshots predate the adapter declarations, so under 'report' the census is red and names every act", () => {
  const v = judgeAdapterCensus({ missingAdapter: 'report', pinned: pinned() }, snapshots, deps);
  assert.equal(v.ok, false);
  assert.ok(v.failures.some((f) => f.includes("not 'refuse'")));
  assert.ok(v.missingAdapters.length > 0);
  assert.ok(v.missingAdapters.includes('treasury.payment.execute'));
  assert.deepEqual(v.missingAdapters, [...v.missingAdapters].sort());
  assert.equal(v.definitions.length, pinned().length);
  for (const d of v.definitions) assert.ok(d.snapshot, d.key);
});

test("green: definitions that declare every act's adapter, under 'refuse', census to an empty list", () => {
  const { snaps, pins } = repinned();
  const v = judgeAdapterCensus({ missingAdapter: 'refuse', pinned: pins }, snaps, deps);
  assert.deepEqual(v.failures, []);
  assert.equal(v.ok, true);
  assert.deepEqual(v.missingAdapters, []);
});

test('NEGATIVE TWINS: the green census with one fact broken is refused, by name', () => {
  const { snaps, pins } = repinned();
  // the dated policy
  assert.match(judgeAdapterCensus({ missingAdapter: 'report', pinned: pins }, snaps, deps).failures.join('\n'), /not 'refuse'/);
  // an act that lost its adapter (real snapshot, real validator)
  const def = structuredClone(snaps[0]!.definition) as { tools: Array<{ capability?: { id: string }; adapter?: unknown }> };
  const act = def.tools.find((t) => t.adapter)!;
  delete act.adapter;
  const v = judgeAdapterCensus({ missingAdapter: 'refuse', pinned: [...pins, { key: 'twin', digest: deps.digestOf(def) }] }, [...snaps, { file: 'twin', definition: def }], deps);
  assert.equal(v.ok, false);
  assert.ok(v.missingAdapters.includes(act.capability!.id));
  // a pinned digest with no snapshot: not censused, never a pass
  const w = judgeAdapterCensus({ missingAdapter: 'refuse', pinned: [...pins, { key: 'agentic-trust/elsewhere', digest: `0x${'ab'.repeat(32)}` }] }, snaps, deps);
  assert.match(w.failures.join('\n'), /no committed snapshot digests to it/);
  // a snapshot claiming a digest is indexed by the digest recomputed here: an edited body under the pinned digest is not found
  const edited = [{ file: 'edited', definition: { ...(snaps[0]!.definition as object), instructions: 'edited after pinning' } }];
  assert.equal(judgeAdapterCensus({ missingAdapter: 'refuse', pinned: [pins[0]!] }, edited, deps).ok, false);
  // no census, an empty one, a malformed entry
  assert.match(judgeAdapterCensus(undefined, snaps, deps).failures[0]!, /publishes no playbook census/);
  assert.match(judgeAdapterCensus({ missingAdapter: 'refuse', pinned: [] }, snaps, deps).failures.join('\n'), /names no pinned definition/);
  assert.match(judgeAdapterCensus({ missingAdapter: 'refuse', pinned: [...pins, { key: 'x', digest: 'nope' }] }, snaps, deps).failures.join('\n'), /not \{ key, digest \}/);
});

test('M17: no judge in the pinned registry-kit fails; a judge with findings fails; a clean one passes', () => {
  assert.match(judgeAdapterSecurity({}, undefined).failures[0]!, /has no aimsAdapterSecurity/);
  const adapters = [{ adapter: 'oauth-outbound', standards: [{ key: 'rfc8693' }], bcps: [{ key: 'rfc9700' }] }];
  assert.deepEqual(judgeAdapterSecurity({}, () => ({ ok: true, findings: [], adapters })), { ok: true, failures: [], adapters: [{ adapter: 'oauth-outbound', standards: ['rfc8693'], bcps: ['rfc9700'] }] });
  const bad = judgeAdapterSecurity({}, () => ({ ok: false, findings: ['shared-signals: no standards-lock entry names this adapter'], adapters }));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.failures, ['shared-signals: no standards-lock entry names this adapter']);
});

test('the statement uses a census only when it is green, fresh, complete and about this estate', () => {
  const now = '2026-12-21T12:00:00.000Z';
  const ok: AdapterCensusReportV1 = {
    kind: 'ap.aims-adapter-census.v1', estate: 'fr-estate-7', runtime: 'https://rt.example', at: '2026-12-21T11:00:00.000Z', result: 'green',
    policy: 'refuse', missingAdapters: [], definitions: [], adapterSecurity: { ok: true, failures: [], adapters: [] }, twins: [{ name: 't', refused: true }], failures: [],
  };
  const o = { estate: 'fr-estate-7', runtime: 'https://rt.example/', now, maxAgeMs: 7 * 86_400_000 };
  assert.equal(censusUnusable(ok, o), null);
  assert.match(censusUnusable({ ...ok, result: 'red', failures: ['policy report'] }, o)!, /red/);
  assert.match(censusUnusable({ ...ok, estate: 'other' }, o)!, /not of fr-estate-7/);
  assert.match(censusUnusable({ ...ok, at: '2026-12-01T00:00:00.000Z' }, o)!, /older than 7 days/);
  assert.match(censusUnusable({ ...ok, at: '2026-12-22T12:00:00.000Z' }, o)!, /future/);
  assert.match(censusUnusable({ ...ok, policy: 'report' }, o)!, /refuse policy/);
  assert.match(censusUnusable({ ...ok, twins: [{ name: 't', refused: false }] }, o)!, /twins/);
  assert.match(censusUnusable({ ...ok, kind: 'x' } as never, o)!, /not an adapter census/);
});
