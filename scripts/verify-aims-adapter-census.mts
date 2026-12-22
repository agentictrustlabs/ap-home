// LIVE GATE verify-aims-adapter-census — AIMS M17 (spec 450 §12 · W5: each adapter's standards-lock entry names the
// security BCP it follows) and spec 450 §2 condition 6 (`missing-adapter`: no playbook act loads without an adapter
// declaration). Read-only; no session, no key: the runtime's /health is public.
//
//   [A2A_URL=<an estate's runtime>] npx tsx scripts/verify-aims-adapter-census.mts [--out aims-adapter-census.json]
//
// Proves, against the live estate:
//   · the runtime's loader and offer run under missingAdapter 'refuse' (as its /health.playbooks says);
//   · every definition it may load (its pinned set) matches a committed snapshot whose digest is recomputed HERE, and
//     every act in it declares its adapter (validated with the pinned capability-claims, the loader's own test);
//   · the standards lock this estate pins (registry-kit's shipped bytes) names, for each of the four adapters, a pinned
//     entry and the security BCPs it follows, each pinned (Ring 0's aimsAdapterSecurity).
// Negative twins (run here, over the live shapes): the same census under 'report' is refused; the same census with one
// pinned definition whose act lost its adapter (a real snapshot, the real validator) is refused naming that act; the
// same pinned lock with one adapter entry's BCP list removed is refused.
// Writes the census (`aims-adapter-census.json`), which `aims-statement.mts --census` reads as the `missingAdapters`
// fact: produced by this gate, attested by its output digest, used only when green, fresh and about this estate.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { definitionDigest, validateAgentHarnessDefinition } from '@agenticprimitives/capability-claims';
import * as conformance from '@agenticprimitives/registry-kit/conformance';
import { judgeAdapterCensus, judgeAdapterSecurity, type AdapterCensusReportV1, type PlaybookCensusV1, type SnapshotV1 } from './lib/aims-adapter-census.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { STANDARDS_LOCK_FILE } from './aims-statement.mts';
import { A2A } from './fixture.mts';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1]! : 'aims-adapter-census.json';

/** Every committed definition snapshot (`.agentic/definitions/**.json`). */
export function readSnapshots(root: string): SnapshotV1[] {
  const base = join(root, '.agentic', 'definitions');
  const found: SnapshotV1[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir).sort()) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith('.json')) found.push({ file: relative(root, p), definition: JSON.parse(readFileSync(p, 'utf8')) });
    }
  };
  try { walk(base); } catch { /* none committed: every pinned digest is then uncensused, which fails */ }
  return found;
}

const deps = {
  digestOf: (d: unknown) => definitionDigest(d as never),
  validate: (d: unknown) => validateAgentHarnessDefinition(d) as { ok: boolean; errors: string[]; findings?: Array<{ code: string; capability: string }> },
};
const securityJudge = (conformance as Record<string, unknown>).aimsAdapterSecurity as Parameters<typeof judgeAdapterSecurity>[1];

if (import.meta.url === `file://${process.argv[1]}`) {
  const { d, runtime } = estateForRuntime(ROOT, A2A);
  const r = await fetch(`${runtime}/health`, { headers: { accept: 'application/json' } });
  const health = (await r.json().catch(() => ({}))) as { playbooks?: PlaybookCensusV1 };
  const snapshots = readSnapshots(ROOT);
  const census = judgeAdapterCensus(health.playbooks, snapshots, deps);
  const lock = JSON.parse(readFileSync(join(ROOT, STANDARDS_LOCK_FILE), 'utf8')) as Record<string, unknown>;
  const security = judgeAdapterSecurity(lock, securityJudge);

  console.log(`${d.id}: runtime ${runtime} (/health ${r.status})`);
  console.log(`  condition 6 — policy ${JSON.stringify(census.policy)} · ${census.definitions.length} pinned definition(s):`);
  for (const x of census.definitions) console.log(`    ${x.missing.length || !x.snapshot ? '✗' : '✓'} ${x.key} ${x.digest.slice(0, 12)}… ${x.snapshot ?? '(no snapshot)'}${x.missing.length ? ` — ${x.missing.length} act(s) without an adapter` : ''}`);
  for (const f of census.failures) console.log(`    ✗ ${f}`);
  console.log(`  M17 — standards lock ${STANDARDS_LOCK_FILE}:`);
  for (const a of security.adapters) console.log(`    ${a.adapter}: ${a.standards.join(', ') || '(no entry)'} → ${a.bcps.join(', ') || '(no BCP)'}`);
  for (const f of security.failures) console.log(`    ✗ ${f}`);

  // ── the twins, over the live shapes ────────────────────────────────────────────────────────────────────────────
  const twins: AdapterCensusReportV1['twins'] = [];
  const live = (health.playbooks ?? { missingAdapter: 'refuse', pinned: [] }) as PlaybookCensusV1;
  // 1. the same census under the dated 'report' policy
  const t1 = judgeAdapterCensus({ ...live, missingAdapter: 'report' }, snapshots, deps);
  twins.push({ name: "the same census under missingAdapter 'report'", refused: !t1.ok && t1.failures.some((f) => f.includes('"report", not \'refuse\'')) });
  // 2. a real snapshot with one act's adapter removed, pinned beside the live set
  const base = snapshots.find((s) => live.pinned.some((p) => p.digest.toLowerCase() === String(deps.digestOf(s.definition)).toLowerCase())) ?? snapshots[0];
  if (base) {
    const def = structuredClone(base.definition) as { tools: Array<{ id: string; capability?: { id?: string }; adapter?: unknown; establishes?: string; risk?: string }> };
    const act = def.tools.find((t) => t.capability && t.establishes !== 'lookup' && t.risk !== 'informational');
    if (act) delete act.adapter;
    const digest = String(deps.digestOf(def)).toLowerCase();
    const t2 = judgeAdapterCensus({ missingAdapter: 'refuse', pinned: [...live.pinned, { key: `${base.file}#twin`, digest }] }, [...snapshots, { file: `${base.file}#twin`, definition: def }], deps);
    const capability = act?.capability?.id ?? act?.id ?? '';
    twins.push({ name: `a pinned definition whose act ${capability} lost its adapter`, refused: !!act && !t2.ok && t2.missingAdapters.includes(capability) });
  } else twins.push({ name: 'a pinned definition whose act lost its adapter (no snapshot to build it from)', refused: false });
  // 3. the pinned lock with one adapter entry's BCP list removed
  const bad = structuredClone(lock) as { targets?: Record<string, { adapter?: string; securityBcp?: string[] }> };
  const entry = Object.values(bad.targets ?? {}).find((e) => e?.adapter);
  if (entry) delete entry.securityBcp;
  const t3 = judgeAdapterSecurity(bad, securityJudge);
  // Refused BY THE JUDGE: with no judge pinned, or no adapter entry to break, the twin proves nothing and is not counted.
  twins.push({ name: "the pinned lock with an adapter entry's securityBcp removed", refused: typeof securityJudge === 'function' && !!entry && !t3.ok });
  for (const t of twins) console.log(`  twin (${t.name}): ${t.refused ? '✓ refused' : '✗ NOT refused — the judge does not bite'}`);

  const failures = [...census.failures, ...security.failures, ...twins.filter((t) => !t.refused).map((t) => `twin not refused: ${t.name}`)];
  const result: AdapterCensusReportV1['result'] = failures.length === 0 && r.ok ? 'green' : 'red';
  const report: AdapterCensusReportV1 = {
    kind: 'ap.aims-adapter-census.v1', estate: d.id, runtime, at: new Date().toISOString(), result,
    policy: census.policy, missingAdapters: census.missingAdapters, definitions: census.definitions, adapterSecurity: security, twins,
    failures: r.ok ? failures : [`/health answered ${r.status}`, ...failures],
  };
  writeFileSync(resolve(ROOT, out), JSON.stringify(report, null, 2));
  console.log(`  census → ${out} (${result})`);
  if (result !== 'green') { console.error('✗ verify-aims-adapter-census'); process.exit(1); }
  console.log('✓ verify-aims-adapter-census');
}
