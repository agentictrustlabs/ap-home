// Local-only tests. Configuration tests use synthetic records in test_deploy_safety.py.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import test from 'node:test';
import { checkWorkerDeployment } from './worker-preflight.mjs';

test('inspection cannot be redirected to a different config, target, vars or secrets file', () => {
  for (const override of ['--env=other', '-e', '--cwd', '--config', '-c', '--var', '--var=x:y',
    '--define', '--env-file', '--secrets-file', '--keep-vars']) {
    assert.throws(() => checkWorkerDeployment('vault', 'sandbox', ['--env', 'sandbox', override]), /reviewed configuration/);
  }
  assert.throws(() => checkWorkerDeployment('agent-runtime', null, []), /named estate/);
});

test('success must be for the master push on the selected commit', () => {
  // Stub both CLIs in a private shell. Do not query a provider or inspect a working tree.
  function gate(ref, outcome, override = '', mode = '') {
    const script = `
      git() {
        case "$1" in
          status) return 0 ;;
          rev-parse) echo sample ;;
          *) return 1 ;;
        esac
      }
      gh() {
        [[ "$*" == *"--workflow ci.yml --event push --branch master --commit sample"* ]] || return 1
        echo "$OUTCOME"
      }
      source scripts/check-estate-ci.sh "$MODE"
    `;
    return spawnSync('bash', ['-c', script], { env: {
      GITHUB_REF: ref, GITHUB_SHA: 'sample', GITHUB_REPOSITORY: 'example/project',
      OUTCOME: outcome, AP_DEPLOY_OVERRIDE: override, MODE: mode,
    } }).status;
  }
  assert.equal(gate('refs/heads/master', 'success'), 0);
  assert.equal(gate('refs/heads/other', 'success'), 1);
  assert.equal(gate('refs/heads/master', 'failure'), 1);
  assert.equal(gate('refs/heads/master', 'success', 'override', '--production'), 1);
  assert.equal(gate('refs/heads/master', 'success', '', '--production'), 0);
});

test('each secret-bearing estate job checks its branch, protected environment and CI', {
  skip: !existsSync('.github/workflows'),
}, () => {
  for (const name of ['demo-people', 'deploy', 'name', 'oneclick']) {
    const text = readFileSync('.github/workflows/estate-' + name + '.yml', 'utf8');
    assert.match(text, /if: github.ref == 'refs\/heads\/master'/);
    assert.match(text, /environment: estate-(deploy|oneclick)/);
    for (const check of ['bash scripts/check-estate-ci.sh', 'scripts/check_deploy_safety.py']) {
      assert(text.includes(check));
      assert(text.indexOf(check) < text.indexOf('secrets.'));
    }
  }
});

test('the one-click builder keeps Home credentials and its key-value store off preview branches', () => {
  for (const script of ['run', 'demo-people']) {
    const text = readFileSync('scripts/estate-oneclick/' + script + '.mts', 'utf8');
    assert.doesNotMatch(text, /['"]preview['"]/);
    assert.match(text, /\['production'\]/);
  }
});

test('the estate build has no cloud login, remote command or issuer key', {
  skip: !existsSync('.github/workflows'),
}, () => {
  const text = readFileSync('.github/workflows/estate-oneclick.yml', 'utf8');
  assert.doesNotMatch(text, /AZURE_CREDENTIALS|azure\/login|\baz (?:vm|network)|mint-token|--signing-key/);
  assert.match(text, /secrets\.ESTATE_WORKER_GRANT/);
  assert.match(text, /vars\.ESTATE_WORKER_GRANT_SHA256/);
  assert.match(text, /vars\.AKCS_ISSUER_SPKI/);
  assert.match(text, /node --import tsx scripts\/estate-oneclick\/run\.mts/);
});
