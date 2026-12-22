import './check-evaluation-install.mjs';
import './check-home-release.mjs';
import { verifyRuntime } from './check-runtime-patches.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

verifyRuntime({ installed: existsSync('node_modules') });
const read = (file) => readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const steward = 'Agentic Primitives Foundation';
const license = read('LICENSE');
assert.match(license, /^MIT License\s+Copyright/);
assert(license.includes('Permission is hereby granted') && license.includes('AS IS'));
for (const file of ['README.md', 'GOVERNANCE.md']) assert(read(file).includes(steward), file);
for (const file of ['CONTRIBUTING.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md']) assert(read(file).trim(), file);

function checkManifest(dir) {
  const pkg = json(dir + '/package.json');
  assert.equal(pkg.license, 'MIT', dir);
  assert.equal(pkg['x-project-steward'], steward, dir);
  assert.equal(pkg.private, true, dir);
}
checkManifest('.');
for (const parent of ['apps', 'packages']) {
  if (!existsSync(parent)) continue;
  for (const name of readdirSync(parent)) {
    const dir = parent + '/' + name;
    if (existsSync(dir + '/package.json')) checkManifest(dir);
  }
}

function checkContainer(dir, keys) {
  checkManifest(dir);
  const docker = read(dir + '/Dockerfile');
  assert.match(docker, /^FROM node:[\w.-]+@sha256:[0-9a-f]{64}$/m);
  assert.match(docker, /^RUN npm ci /m);
  const lock = json(dir + '/package-lock.json').packages;
  const dependencies = json(dir + '/package.json').dependencies;
  assert.deepEqual(lock[''].dependencies, dependencies);
  for (const [name, version] of Object.entries(dependencies)) assert.equal(lock['node_modules/' + name].version, version);
  for (const [path, pkg] of Object.entries(lock)) if (path) assert.match(pkg.integrity, /^sha512-/, path);
  assert.equal(read(dir + '/LICENSE'), license);
  if (!keys) return;
  const notice = read(dir + '/THIRD_PARTY_NOTICES.md');
  assert(notice.includes('Copyright (c) 2026 Ethereum Foundation') && notice.includes('Permission is hereby granted'));
  assert(docker.includes('COPY LICENSE THIRD_PARTY_NOTICES.md ./'));
  assert(docker.includes('sha256sum -c /keys.sha256'));
  const pins = read(dir + '/keys.sha256').trim().split('\n').map((line) => {
    assert.match(line, /^[0-9a-f]{64}  1k_(prepare|show)_(proving|verifying)\.key$/);
    return line.split('  ')[1];
  });
  assert.deepEqual(pins.sort(), keys.flatMap((type) => ['1k_prepare_' + type + '.key', '1k_show_' + type + '.key']).sort());
}

const runtime = 'apps/agent-runtime/runtime-container';
checkContainer('apps/holder-prover', ['proving', 'verifying']);
checkContainer(runtime);
assert.doesNotMatch(read(runtime + '/Dockerfile'), /@anthropic-ai|claude-code/);
assert.deepEqual(readdirSync(runtime).filter((name) => /dockerfile/i.test(name)), ['Dockerfile']);
assert.doesNotMatch(read(runtime + '/package-lock.json'), /@anthropic-ai|claude-code/);
assert.deepEqual(read(runtime + '/.dockerignore').trim().split(/\r?\n/), ['*', '!package.json', '!package-lock.json', '!serve.sh', '!LICENSE']);
assert.doesNotMatch(read('demo/personas.json'), /"(privateKey|mnemonic|seedPhrase)"\s*:|0x[0-9a-f]{64}\b/i);
const notices = read('apps/home/public/third-party-notices.txt');
for (const term of ['Feather', 'Lucide', 'Eclipse Public License', 'Apache License']) assert(notices.includes(term), term);

assert(notices.includes('/native-image-notices.txt'));
const native = read('apps/home/public/native-image-notices.txt');
for (const term of ['GNU LESSER GENERAL PUBLIC LICENSE', 'GNU GENERAL PUBLIC LICENSE', 'MOZILLA PUBLIC LICENSE']) {
  assert(native.includes(term), term);
}

const appendix = read('apps/home/public/dependency-licenses.txt');
const { createHash } = await import('node:crypto');
const lockDigest = createHash('sha256').update(read('pnpm-lock.yaml')).digest('hex');
assert(appendix.includes(license.trim()), 'Delivered project license is missing');
assert(appendix.includes('Dependency lock SHA-256 ' + lockDigest), 'Refresh dependency-licenses.txt and review upstream terms');

console.log('Foundation release checks passed for ' + json('package.json').name);
