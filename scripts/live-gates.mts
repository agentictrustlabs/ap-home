/**
 * Spec 392 — THE LIVE GATES, RUN AS ONE JOB. Every wave shipped with a live verify script and, beside its
 * positive, an authority twin — the forged child, the revoked grant, the expired window, the span that must
 * not carry the payee. They were run by hand, once, the day the wave shipped. This runs the ledger
 * (`scripts/live-gates.json`) end to end against the deployed estate and says, per gate: passed or failed,
 * how long, and the last lines it printed — so a regression is a red line in the morning, not a discovery
 * during the next wave.
 *
 *   pnpm check:live-gates                    (every gate, in order, paced for the model plan's meter)
 *   pnpm check:live-gates --only a,b         (a subset by id)
 *   HOME_URL=… pnpm check:live-gates         (another Home)
 *
 * Deterministic judge: each script decides its own pass/fail (exit code); this never re-reads a reply. A
 * gate that times out is a failure with that word. The report (`live-gates-report.json`) is what the nightly
 * uploads; the table is what a person reads.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface Gate { id: string; script: string; spec: string; proves: string; twin: string; required: boolean; paced?: boolean; timeoutSec?: number; env?: Record<string, string> }
interface Ledger { home: string; fixture?: string; chainId?: number; interactionsServiceSa?: string; gates: Gate[] }
interface Result { id: string; spec: string; ok: boolean; required: boolean; ms: number; status: 'passed' | 'failed' | 'timed out' | 'skipped'; tail: string[] }

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const ledger = JSON.parse(readFileSync(resolve(ROOT, 'scripts/live-gates.json'), 'utf8')) as Ledger;
const only = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? (process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined);
const wanted = only ? new Set(only.split(',').map((s) => s.trim()).filter(Boolean)) : null;
const gates = ledger.gates.filter((g) => !wanted || wanted.has(g.id));
if (!gates.length) { console.error(`no gates match ${only}`); process.exit(2); }
const PACE_MS = Number(process.env.LIVE_GATES_PACE_MS ?? 20_000);
const HOME = process.env.HOME_URL ?? ledger.home;
const FIXTURE: Record<string, string> = ledger.fixture ? { FIXTURE_JSON: resolve(ROOT, ledger.fixture) } : {};   // the roster the gates read (scripts/fixture.mts)

// ── PRE-STEP (2026-12-02 diagnosis) — a person's DEL-001 session leaf lives 12 h and only a browser Home open renewed it;
// a gate that signs in through /connect/demo-signin never opens a Home, so by the 04:17 UTC run every persona's agent
// answered every private read `session_leaf_required` ("You have no treasury"). Renew each roster persona's leaf the way
// the browser does (scripts/renew-persona-session.mts, the same builder and checks), once, before the gates. It writes
// the persona's own interactions grant + a fresh leaf into her own object — nothing else, nothing public. A Home that
// already renews at demo-signin answers `current` and nothing is written. A failed renewal is printed, never fatal: the
// gates then report the truth they would have reported. `LIVE_GATES_RENEW=0` turns it off.
const chainId = process.env.NEXT_PUBLIC_CHAIN_ID ?? (ledger.chainId && HOME === ledger.home ? String(ledger.chainId) : '');   // verify-golden-journey needs it: a chain id is part of what a signature means, there is no default
const interactionsSa = process.env.NEXT_PUBLIC_INTERACTIONS_SERVICE_SA ?? (HOME === ledger.home ? ledger.interactionsServiceSa : undefined) ?? '';
const GATE_ENV: Record<string, string> = chainId ? { NEXT_PUBLIC_CHAIN_ID: chainId } : {};
if (process.env.LIVE_GATES_RENEW !== '0' && chainId && /^0x[0-9a-fA-F]{40}$/.test(interactionsSa)) {
  if (ledger.fixture) process.env.FIXTURE_JSON = resolve(ROOT, ledger.fixture);
  process.env.HOME_URL = HOME;
  const { fixture } = await import('./fixture.mts');
  const handles = [...new Set(Object.values(fixture.people).filter(Boolean))];
  console.log(`session leaves · renewing ${handles.join(', ')} at ${HOME}`);
  for (const handle of handles) {
    const r = spawnSync('npx', ['tsx', 'scripts/renew-persona-session.mts', '--home', HOME, '--handle', handle], { cwd: ROOT, env: { ...process.env, NEXT_PUBLIC_CHAIN_ID: chainId, NEXT_PUBLIC_INTERACTIONS_SERVICE_SA: interactionsSa }, encoding: 'utf8', timeout: 90_000 });
    const last = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter((l) => l && !/^npm warn/.test(l)).slice(-1)[0] ?? '';
    console.log(`  ${r.status === 0 ? '✓' : '✗'} ${handle}: ${last.slice(0, 180)}`);
  }
  // A pinned playbook the lock does not approve is refused and the agent runs bare (scripts/reconcile-persona-playbook.mts).
  for (const handle of handles) {
    const r = spawnSync('npx', ['tsx', 'scripts/reconcile-persona-playbook.mts', '--home', HOME, '--handle', handle], { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 120_000 });
    const last = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter((l) => l && !/^npm warn/.test(l)).slice(-1)[0] ?? '';
    console.log(`  ${r.status === 0 ? '✓' : '✗'} playbook ${last.slice(0, 180)}`);
  }
  // The steward's organization-class agents have their own leaf (see renew-persona-session.mts --orgs).
  if (fixture.people.steward) {
    const r = spawnSync('npx', ['tsx', 'scripts/renew-persona-session.mts', '--home', HOME, '--handle', fixture.people.steward, '--orgs'], { cwd: ROOT, env: { ...process.env, NEXT_PUBLIC_CHAIN_ID: chainId, NEXT_PUBLIC_INTERACTIONS_SERVICE_SA: interactionsSa }, encoding: 'utf8', timeout: 180_000 });
    const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter((l) => /^org /.test(l));
    console.log(`  ${r.status === 0 ? '✓' : '✗'} ${fixture.people.steward}'s organizations`);
    for (const l of lines) console.log(`      ${l.slice(0, 200)}`);
  }
  console.log('');
}

const results: Result[] = [];
console.log(`live gates · ${gates.length} of ${ledger.gates.length} · ${HOME}\n`);
for (const [i, g] of gates.entries()) {
  if (i > 0 && g.paced && PACE_MS > 0) await new Promise((r) => setTimeout(r, PACE_MS));
  const t0 = Date.now();
  process.stdout.write(`▶ ${g.id.padEnd(26)} ${g.spec.padEnd(20)} `);
  const run = spawnSync('npx', ['tsx', g.script], { cwd: ROOT, env: { ...process.env, ...GATE_ENV, ...FIXTURE, HOME_URL: HOME, ...(g.env ?? {}) }, encoding: 'utf8', timeout: (g.timeoutSec ?? 300) * 1000, maxBuffer: 16 * 1024 * 1024 });
  const ms = Date.now() - t0;
  const timedOut = run.error?.name === 'Error' && /ETIMEDOUT|TIMEOUT/i.test(String(run.error?.message ?? run.signal ?? ''));
  const out = `${run.stdout ?? ''}\n${run.stderr ?? ''}`.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l && !/^npm warn/.test(l));
  // A gate that cannot run because a PREREQUISITE the estate does not yet hold (a second Home's caller token, a
  // foreign runtime) says so with `⊘ skipped:` and exits 0 — SKIPPED is its own status, never a pass: the morning's
  // table shows it waiting, and the trend does not count it as green.
  const skipped = run.status === 0 && out.some((l) => /^⊘ skipped:/.test(l));
  const status: Result['status'] = timedOut || run.signal === 'SIGTERM' ? 'timed out' : skipped ? 'skipped' : run.status === 0 ? 'passed' : 'failed';
  const tail = out.slice(-8);
  results.push({ id: g.id, spec: g.spec, ok: status === 'passed', required: g.required, ms, status, tail });
  console.log(`${status === 'passed' ? '✓' : status === 'skipped' ? '⊘' : '✗'} ${status} in ${(ms / 1000).toFixed(1)}s`);
  if (status !== 'passed') for (const l of tail) console.log(`    │ ${l.slice(0, 200)}`);
}

const failedRequired = results.filter((r) => !r.ok && r.required && r.status !== 'skipped');
const failedOptional = results.filter((r) => !r.ok && !r.required && r.status !== 'skipped');
const skippedGates = results.filter((r) => r.status === 'skipped');
console.log(`\n── live gates ──`);
console.log(`| gate | spec | result | time |\n| --- | --- | --- | --- |`);
for (const r of results) console.log(`| ${r.id} | ${r.spec} | ${r.ok ? '✓ passed' : r.status === 'skipped' ? `⊘ skipped — ${r.tail.find((l) => /^⊘ skipped:/.test(l))?.replace(/^⊘ skipped:\s*/, '') ?? 'a prerequisite is missing'}` : `✗ ${r.status}${r.required ? '' : ' (advisory)'}`} | ${(r.ms / 1000).toFixed(1)}s |`);
const report = { at: new Date().toISOString(), home: HOME, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results, ledger: gates.map((g) => ({ id: g.id, spec: g.spec, proves: g.proves, twin: g.twin, required: g.required })) };
writeFileSync(resolve(ROOT, 'live-gates-report.json'), JSON.stringify(report, null, 2));
console.log(`\n${report.passed} passed, ${report.failed - skippedGates.length} failed${failedOptional.length ? ` (${failedOptional.length} advisory)` : ''}${skippedGates.length ? `, ${skippedGates.length} skipped (waiting on a prerequisite)` : ''} · live-gates-report.json`);
if (failedRequired.length) { console.error(`\n✗ ${failedRequired.length} required gate(s) failed: ${failedRequired.map((r) => r.id).join(', ')}`); process.exit(1); }
console.log(`\n✓ every required live gate holds.`);
