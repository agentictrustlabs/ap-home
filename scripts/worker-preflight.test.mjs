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

test('an estate uses only successful CI for the current master of the intended repository', () => {
  // Both CLIs are stubs. No real repositories or provider calls.
  const sha = 'a'.repeat(40);
  function gate(mode, changes = {}) {
    const script = `
      git() {
        if [[ "$1" == -C ]]; then [[ "$2" == ap-town ]] || return 1; shift 2; fi
        case "$1" in
          status) printf '%s' "$DIRTY" ;;
          rev-parse) echo "$SELECTED" ;;
          merge-base) [[ "$2" == --is-ancestor && "$3" == "$SELECTED" && "$4" == HEAD ]] ;;
          *) return 1 ;;
        esac
      }
      gh() {
        case "$1" in
          repo) echo "$EXPECTED_REPO" ;;
          api)
            [[ "$2" == "repos/$EXPECTED_REPO/git/ref/heads/master" ]] || return 1
            echo "$TIP" ;;
          run)
            [[ "$*" == *"--repo $EXPECTED_REPO --workflow ci.yml --event push --branch master --commit $SELECTED --limit 1"* ]] || return 1
            echo "$OUTCOME" ;;
          *) return 1 ;;
        esac
      }
      source scripts/check-estate-ci.sh "$MODE" "$GITHUB_REPOSITORY"
    `;
    return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: {
      GITHUB_REF: 'refs/heads/master', GITHUB_SHA: sha, GITHUB_REPOSITORY: 'example/project', AP_TOWN_REPO: 'example/town',
      EXPECTED_REPO: mode === '--town' ? 'example/town' : 'example/project',
      OUTCOME: 'success', SELECTED: sha, TIP: sha, MODE: mode, ...changes,
    } });
  }
  for (const mode of ['', '--confirm', '--town', '--production', '--local-source']) {
    const result = gate(mode);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), mode === '--local-source' ? sha : '');
    for (const changes of [{ OUTCOME: 'failure' }, { OUTCOME: 'cancelled' }, { TIP: 'b'.repeat(40) }, { TIP: '' }]) {
      assert.notEqual(gate(mode, changes).status, 0, mode);
    }
  }
  assert.notEqual(gate('--confirm', { OUTCOME: 'pending' }).status, 0);
  assert.notEqual(gate('', { GITHUB_REF: 'refs/heads/other' }).status, 0);
  assert.notEqual(gate('', { GITHUB_SHA: 'b'.repeat(40) }).status, 0);
  assert.notEqual(gate('--production', { AP_DEPLOY_OVERRIDE: 'override' }).status, 0);
  assert.notEqual(gate('--town', { DIRTY: 'modified' }).status, 0);
  assert.notEqual(gate('--town', { AP_TOWN_REPO: 'example/wrong' }).status, 0);
  assert.notEqual(gate('--unknown').status, 0);
});

test('each secret-bearing estate job checks its branch, protected environment and CI', {
  skip: !existsSync('.github/workflows'),
}, () => {
  for (const name of ['demo-people', 'deploy', 'name', 'oneclick']) {
    const text = readFileSync('.github/workflows/estate-' + name + '.yml', 'utf8');
    assert.match(text, /if: github.ref == 'refs\/heads\/master'/);
    assert.match(text, /environment: estate-(deploy|oneclick)/);
    const confirm = text.indexOf('bash scripts/check-estate-ci.sh --confirm');
    assert(confirm > text.lastIndexOf('pnpm install --frozen-lockfile'));
    const action = { 'demo-people': 'Make the demo people', deploy: 'deploy', name: 'Register the name', oneclick: 'Build the estate' }[name];
    assert(confirm < text.indexOf('- name: ' + action + '\n'));
    if (name === 'oneclick' || name === 'demo-people') {
      assert.match(text, /ref: master\s+path: ap-town/);
      const town = text.indexOf('bash scripts/check-estate-ci.sh --town');
      assert(town > text.indexOf('path: ap-town') && town < confirm);
    }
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
