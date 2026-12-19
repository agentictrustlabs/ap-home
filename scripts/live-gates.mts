// Spec 392. pnpm check:live-gates retains the nightly renewal pre-step.
// pnpm live-gates runs only gates. Both support --only id,id and --only=id,id.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Gate { id: string; script: string; spec: string; proves: string; twin: string; required: boolean; paced?: boolean; timeoutSec?: number; env?: Record<string, string> }
interface Ledger { home: string; fixture?: string; chainId?: number; interactionsServiceSa?: string; gates: Gate[] }
interface Result { id: string; spec: string; ok: boolean; required: boolean; ms: number; status: 'passed' | 'failed' | 'timed out' | 'skipped'; tail: string[] }

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ledger = JSON.parse(readFileSync(resolve(ROOT, 'scripts/live-gates.json'), 'utf8')) as Ledger;

export function selectGates(args: string[]): Gate[] {
  let only: string | undefined;
  if (args.length === 2 && args[0] === '--only') only = args[1];
  else if (args.length === 1 && args[0]?.startsWith('--only=')) only = args[0].slice(7);
  else if (args.length) throw Error('Expected --only id,id');
  const wanted = only?.split(',').map(s => s.trim());
  const gates = ledger.gates.filter(g => !wanted || wanted.includes(g.id));
  if (!gates.length || (wanted && gates.length !== wanted.length)) throw Error('Unknown or duplicate gate');
  for (const g of gates) {
    if (!/^[a-z0-9-]+$/.test(g.id) || !/^scripts\/(?:verify|trace|measure)-[a-z0-9-]+\.mts$/.test(g.script)
      || typeof g.required !== 'boolean' || !Number.isInteger(g.timeoutSec ?? 300)
      || (g.timeoutSec ?? 300) < 1 || (g.timeoutSec ?? 300) > 3600
      || Object.entries(g.env ?? {}).some(([key, value]) => key !== 'CROSS' || value !== '1')) {
      throw Error('Unexpected ledger entry');
    }
  }
  return gates;
}

// The existing trend consumer classifies the last eight lines in this order.
// Only a fixed category label with a matching keyword can leave this process.
const classes: [RegExp, string][] = [
  [/auth failed — mcp|rate-limited|throttled|vault budget/i, 'vault budget or throttled call'],
  [/unknown_tool|not exposed by this agent|assignment digest mismatch/i, 'playbook drift (unknown_tool or assignment digest mismatch)'],
  [/credit_balance|insufficient credit|out of credit|quota|TPM/i, 'model credit or quota'],
  [/D1_ERROR|Network connection lost|fetch failed|ECONNRESET|ETIMEDOUT|\b50[234]\b/i, 'infrastructure (D1_ERROR or network)'],
  [/record_scope_denied|re-issue/i, 'grant scope (record_scope_denied or re-issue)'],
  [/\b403\b|not a declared approver|steward standing|only the organization|not yours to|authority_denied|refused/i, 'authority refused'],
  [/\b409\b|already/i, 'conflict (409 or already decided)'],
  [/✗/, '✗ gate assertion'],
];

function safeTail(status: Result['status'], lines: string[]): string[] {
  if (status === 'passed') return [];
  if (status === 'skipped') return ['⊘ skipped: prerequisite unavailable'];
  if (status === 'timed out') return ['ledger timeout'];
  const tail = lines.slice(-8).join('\n');
  return [classes.find(([pattern]) => pattern.test(tail))?.[1] ?? 'unclassified'];
}

// A prior nightly artifact may contain raw output. Rebuild only trend fields from
// known gate identities before the trend renderer reads or prints any sample.
export function safeHistory(json: string) {
  const report = JSON.parse(json) as { at: string; results: Result[] };
  const at = new Date(report.at).toISOString();
  const results = report.results.flatMap(r => {
    const g = ledger.gates.find(gate => gate.id === r.id);
    if (!g || !['passed', 'failed', 'timed out', 'skipped'].includes(r.status)) return [];
    return [{ id: g.id, spec: g.spec, required: g.required, ok: r.status === 'passed', status: r.status,
      tail: safeTail(r.status, Array.isArray(r.tail) ? r.tail.filter(l => typeof l === 'string') : []) }];
  });
  return { at, results };
}

function execute(script: string, args: string[], env: NodeJS.ProcessEnv, timeout: number) {
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: ROOT, env, encoding: 'utf8', timeout: timeout * 1000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
  });
}

async function renewSessions(home: string, chainId: string, interactionsSa: string) {
  if (ledger.fixture) process.env.FIXTURE_JSON = resolve(ROOT, ledger.fixture);
  process.env.HOME_URL = home;
  const { fixture } = await import('./fixture.mts');
  const handles = [...new Set(Object.values(fixture.people).filter(Boolean))];
  const env = { ...process.env, NEXT_PUBLIC_CHAIN_ID: chainId, NEXT_PUBLIC_INTERACTIONS_SERVICE_SA: interactionsSa };
  // The nightly has always treated renewal failures as advisory. Exclude all
  // child output, including persona handles and any error response bodies.
  const setup = (script: string, handle: string, timeout: number, orgs = false) => {
    const args = ['--home', home, '--handle', handle, ...(orgs ? ['--orgs'] : [])];
    const run = execute(script, args, env, timeout);
    if (run.error || run.status !== 0) console.warn('Advisory failure in ' + script + (orgs ? ' (organizations)' : ''));
  };
  for (const handle of handles) setup('scripts/renew-persona-session.mts', handle, 90);
  for (const handle of handles) setup('scripts/reconcile-persona-playbook.mts', handle, 120);
  if (fixture.people.steward) setup('scripts/renew-persona-session.mts', fixture.people.steward, 180, true);
}

async function run(renew: boolean) {
  const gates = selectGates(process.argv.slice(2));
  const pace = Number(process.env.LIVE_GATES_PACE_MS ?? 20_000);
  const home = process.env.HOME_URL ?? ledger.home;
  const url = new URL(home);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!Number.isSafeInteger(pace) || pace < 0 || pace > 2_147_483_647 || url.username || url.password
    || url.search || url.hash || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw Error('Invalid runner settings');
  }
  const chainId = process.env.NEXT_PUBLIC_CHAIN_ID ?? (ledger.chainId && home === ledger.home ? String(ledger.chainId) : '');
  const interactionsSa = process.env.NEXT_PUBLIC_INTERACTIONS_SERVICE_SA ?? (home === ledger.home ? ledger.interactionsServiceSa : undefined) ?? '';
  if (renew && process.env.LIVE_GATES_RENEW !== '0' && chainId && /^0x[0-9a-fA-F]{40}$/.test(interactionsSa)) {
    await renewSessions(home, chainId, interactionsSa);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, HOME_URL: home };
  if (chainId) env.NEXT_PUBLIC_CHAIN_ID = chainId;
  if (ledger.fixture) env.FIXTURE_JSON = resolve(ROOT, ledger.fixture);
  if (!renew) env.LIVE_GATES_RENEW = '0';
  const results: Result[] = [];
  console.log('live gates · ' + gates.length + ' of ' + ledger.gates.length);
  for (const [i, g] of gates.entries()) {
    if (i > 0 && g.paced && pace > 0) await new Promise(r => setTimeout(r, pace));
    const start = Date.now();
    const child = execute(g.script, [], { ...env, ...g.env }, g.timeoutSec ?? 300);
    const ms = Date.now() - start;
    const lines = [child.stdout, child.stderr].join('\n').split(/\r?\n/).filter(l => l.trim() && !/^npm warn/.test(l));
    const timedOut = (child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const status = timedOut ? 'timed out' : child.error || child.status !== 0 ? 'failed'
      : lines.some(l => /^⊘ skipped:/.test(l)) ? 'skipped' : 'passed';
    results.push({ id: g.id, spec: g.spec, ok: status === 'passed', required: g.required, ms, status, tail: safeTail(status, lines) });
    console.log(g.id + ' · ' + status + ' in ' + (ms / 1000).toFixed(1) + 's');
  }

  const failed = results.filter(r => !r.ok && r.status !== 'skipped');
  const required = failed.filter(r => r.required);
  const skipped = results.filter(r => r.status === 'skipped').length;
  const passed = results.filter(r => r.ok).length;
  console.log('\n── live gates ──\n| gate | spec | result | time |\n| --- | --- | --- | --- |');
  for (const r of results) {
    const label = r.ok ? '✓ passed' : r.status === 'skipped' ? '⊘ skipped' : '✗ ' + r.status + (r.required ? '' : ' (advisory)');
    console.log('| ' + r.id + ' | ' + r.spec + ' | ' + label + ' | ' + (r.ms / 1000).toFixed(1) + 's |');
  }
  const report = { at: new Date().toISOString(), home: url.origin, passed, failed: failed.length, skipped, results,
    ledger: gates.map(({ id, spec, proves, twin, required }) => ({ id, spec, proves, twin, required })) };
  writeFileSync(resolve(ROOT, 'live-gates-report.json'), JSON.stringify(report, null, 2));
  console.log('\n' + passed + ' passed, ' + failed.length + ' failed, ' + skipped + ' skipped · live-gates-report.json');
  if (required.length) {
    console.error('Required gates failed: ' + required.map(r => r.id).join(', '));
    process.exitCode = 1;
  }
}

export async function runLiveGates(options: { renew: boolean }) {
  try { await run(options.renew); }
  catch {
    console.error('Live gates aborted. Check --only id,id, the ledger, HOME_URL, pace and local installation.');
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runLiveGates({ renew: true });
}
