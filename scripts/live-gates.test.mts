// Use the real CLI in a disposable workspace containing only synthetic children.
// No deployed endpoint, operator fixture, or real verification script is executed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { safeHistory, selectGates } from './live-gates.mts';

const scripts = fileURLToPath(new URL('.', import.meta.url));
const read = (file: string) => readFileSync(file, 'utf8');
const marker = 'synthetic-private-value';

function workspace(t: TestContext) {
  const root = mkdtempSync(join(scripts, '.gate-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'scripts');
  mkdirSync(dir);
  for (const file of ['live-gates.mts', 'live-gates-runner.mts', 'live-gates-trend.mts']) {
    copyFileSync(join(scripts, file), join(dir, file));
  }
  const bodies = {
    pass: "if (process.env.NEXT_PUBLIC_CHAIN_ID !== '123' || process.env.CROSS !== '1') process.exit(99);",
    skip: "console.log('⊘ skipped: ' + process.env.SAMPLE);",
    advisory: "console.error('unknown_tool ' + process.env.SAMPLE); process.exitCode = 3;",
    deny: "console.log('⊘ skipped: ' + process.env.SAMPLE); console.error('✗ refused'); process.exitCode = 1;",
    slow: "setInterval(() => {}, 500);",
  };
  const gates = Object.entries(bodies).map(([id, body]) => {
    const script = 'scripts/verify-' + id + '.mts';
    writeFileSync(join(root, script), 'console.log(process.env.SAMPLE);\n' + body);
    return { id, script, spec: 'demo', required: id !== 'advisory', timeoutSec: id === 'slow' ? 1 : 5,
      paced: true, env: { CROSS: '1' } };
  });
  writeFileSync(join(dir, 'live-gates.json'), JSON.stringify({
    home: 'https://synthetic.invalid', chainId: 123, interactionsServiceSa: '0x' + '1'.repeat(40), gates,
  }));
  writeFileSync(join(dir, 'fixture.mts'), "export const fixture = { people: { steward: 'demo' } };");
  for (const file of ['renew-persona-session.mts', 'reconcile-persona-playbook.mts']) {
    writeFileSync(join(dir, file),
      "import { appendFileSync } from 'node:fs'; appendFileSync('setup.txt', 'x'); console.log(process.env.SAMPLE);");
  }
  return {
    root,
    run(file: string, args: string[], renew = '1') {
      const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/' + file, ...args], {
        cwd: root, env: { LIVE_GATES_RENEW: renew, LIVE_GATES_PACE_MS: '0', SAMPLE: marker },
        timeout: 20_000, encoding: 'utf8',
      });
      assert.ifError(res.error);
      assert(!res.stdout.includes(marker) && !res.stderr.includes(marker));
      return res;
    },
    report() {
      const data = read(join(root, 'live-gates-report.json'));
      assert(!data.includes(marker));
      return JSON.parse(data);
    },
  };
}

test('both --only forms select existing ledger entries in ledger order and reject partial matches', () => {
  const all = selectGates([]);
  assert(all.every(g => existsSync(join(scripts, '..', g.script))));
  const ids = ['verify-route', 'verify-provenance-hop'];
  assert.deepEqual(selectGates(['--only', [...ids].reverse().join(', ')]).map(g => g.id), ids);
  assert.deepEqual(selectGates(['--only=' + ids.join(',')]).map(g => g.id), ids);
  for (const args of [['--only'], ['--only='], ['--only', ','], ['--only', 'verify-route,missing'],
    ['--only', 'verify-route,verify-route'], ['--only', 'verify-route', '--extra'], ['--unexpected']]) {
    assert.throws(() => selectGates(args));
  }
});

test('the new entrypoint cannot add renewals even when explicitly enabled in the environment', t => {
  const w = workspace(t);
  const res = w.run('live-gates-runner.mts', ['--only=skip,pass,advisory']);
  assert.equal(res.status, 0, res.stderr);
  assert(!existsSync(join(w.root, 'setup.txt')));
  assert.match(res.stdout, /── live gates ──/);
  const report = w.report();
  assert.deepEqual([report.passed, report.skipped, report.failed], [1, 1, 1]);
  assert.deepEqual(report.results.map((r: { status: string }) => r.status), ['passed', 'skipped', 'failed']);
  assert.equal(report.results[1].ok, false);
  assert.match(report.results[2].tail[0], /playbook drift/);
});

test('a failed gate cannot claim a skip, and a timeout also fails the job', t => {
  const w = workspace(t);
  const res = w.run('live-gates-runner.mts', ['--only', 'deny,slow']);
  assert.equal(res.status, 1, res.stderr);
  const { results } = w.report();
  assert.equal(results[0].status, 'failed');
  assert.deepEqual(results[0].tail, ['authority refused']);
  assert.equal(results[1].status, 'timed out');
});

test('the original nightly alone retains its opt-out renewal and playbook steps', t => {
  const w = workspace(t);
  assert.equal(w.run('live-gates.mts', ['--only', 'pass,unknown']).status, 2);
  assert(!existsSync(join(w.root, 'live-gates-report.json')));
  assert.equal(w.run('live-gates.mts', ['--only', 'pass'], '0').status, 0);
  assert(!existsSync(join(w.root, 'setup.txt')));
  assert.equal(w.run('live-gates.mts', ['--only', 'pass']).status, 0);
  assert.equal(read(join(w.root, 'setup.txt')), 'xxx');
});

test('history projects onto fixed labels and the existing trend renderer recovers every class', t => {
  const w = workspace(t);
  const samples = ['throttled', 'unknown_tool', 'quota', 'fetch failed', 'record_scope_denied', '403', '409', '✗', 'other'];
  const rows = samples.map(sample => ({ id: 'verify-route', spec: marker, status: 'failed', tail: [sample + ' ' + marker] }));
  rows.push({ id: marker, spec: marker, status: 'failed', tail: [marker] });
  for (const day of ['01', '02']) {
    const history = safeHistory(JSON.stringify({ at: '2026-01-' + day + 'T00:00:00Z', results: rows }));
    assert.equal(history.results.length, samples.length);
    assert(!JSON.stringify(history).includes(marker));
    writeFileSync(join(w.root, day + '.json'), JSON.stringify(history));
  }
  const result = w.run('live-gates-trend.mts', ['01.json', '02.json']);
  assert.equal(result.status, 0, result.stderr);
  const md = read(join(w.root, 'live-gates-trend.md'));
  assert(!md.includes(marker));
  assert.match(md, /9 recurring/);
  for (const cls of ['vault-throttle', 'playbook-drift', 'model-credit', 'infra', 'grant-scope', 'authority-refused',
    'conflict', 'assertion', 'unclassified']) assert(md.includes('| \x60' + cls + '\x60 |'));
});

test('nightly forwards the dispatch input only through a quoted environment variable', { skip:
  !existsSync(join(scripts, '../.github/workflows/live-gates-nightly.yml')) }, () => {
  const text = read(join(scripts, '../.github/workflows/live-gates-nightly.yml'));
  const uses = text.split('\n').filter(line => line.includes('github.event.inputs.only'));
  assert.deepEqual(uses.map(line => line.trim()), ['ONLY: $' + '{{ github.event.inputs.only }}']);
  assert(text.includes('set -o pipefail'));
  assert(text.includes('pnpm check:live-gates --only "$ONLY" | tee live-gates.txt'));
  assert(text.includes('safeHistory(readFileSync(0, "utf8"))'));
});
