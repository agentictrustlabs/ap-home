// Source snapshots verify the patch bytes and pins. An installed workspace
// must also prove the code Node and the Worker bundler actually resolve.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, existsSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const scope = '@agenticprimitives';
const required = ['audit', 'coordination', 'harness', 'key-custody', 'orchestration', 'provenance', 'provenance-node'];

function tree(dist, extension) {
  const h = createHash('sha256');
  const names = readdirSync(dist, { recursive: true })
    .map(file => file.split(sep).join('/')).filter(file => file.endsWith(extension)).sort();
  for (const file of names) h.update(file + '\0' + sha(join(dist, file)) + '\n');
  return h.digest('hex');
}

export function verifyRuntime({ installed = true } = {}) {
  const pins = json('agentic.lock.json').packages;
  const bases = json('patches/runtime-bases.json');
  const review = json('patches/runtime-review.json');
  const lock = read('pnpm-lock.yaml').replaceAll('\r\n', '\n');
  const patches = json('package.json').pnpm.patchedDependencies;
  assert.deepEqual(Object.keys(bases).sort(), required);
  assert.deepEqual(Object.keys(review.packages).sort(), required.slice(1));
  assert.equal(Object.keys(patches).length, required.length - 1);
  const [, pkgText, snapshots] = lock.split(/^(?:packages|snapshots):\n/m);
  const paths = new Map();
  for (const name of required) {
    const base = bases[name];
    const id = scope + '/' + name;
    const spec = id + '@' + base.version;
    assert.equal(pins[id], base.version, id + ' pin changed');
    const rows = pkgText.split('\n').filter(line => line.startsWith("  '" + id + '@'));
    assert.deepEqual(rows, ["  '" + spec + "':"], 'Unexpected version of ' + id);
    assert(pkgText.includes(rows[0] + '\n    resolution: {integrity: ' + base.integrity + '}'), id + ' archive changed');
    const active = review.packages[name] ?? base;
    let prefix = "  '" + spec;
    if (name !== 'audit') {
      const path = 'patches/' + name + '.patch';
      assert.equal(patches[spec], path, spec + ' patch not enabled');
      assert.equal(sha(path), active.patchSHA256, spec + ' patch differs from review');
      assert.equal(base.originalJS, active.originalJS);
      const lines = lock.split("  '" + spec + "':\n")[1]?.split('\n');
      assert.equal(lines?.[1], '    path: ' + path, spec + ' patch missing from lock');
      const hash = lines[0].match(/^    hash: ([a-z2-7]{26})$/)?.[1];
      assert(hash, 'Missing pnpm patch hash for ' + spec);
      prefix += '(patch_hash=' + hash + ')';
    }
    const resolutions = snapshots.split('\n').filter(line => line.startsWith("  '" + id + '@'));
    assert(resolutions.length && resolutions.every(row => row.startsWith(prefix)), 'Unreviewed snapshot of ' + id);
    if (!installed) continue;
    const root = realpathSync(join('apps/agent-runtime/node_modules', id));
    paths.set(name, root);
    assert.equal(sha(join(root, 'package.json')), active.installedManifest ?? base.manifest, id + ' package entry points changed');
    assert.equal(tree(join(root, 'dist'), '.js'), active.installedJS, id + ' runtime differs from review');
    assert.equal(tree(join(root, 'dist'), '.d.ts'), active.installedTypes, id + ' declarations differ from review');
  }
  if (!installed) return;
  // Traverse active workspace and pnpm peer links, never orphaned cache folders.
  const scopes = new Set([join('node_modules', scope)]);
  for (const group of ['apps', 'examples']) {
    if (!existsSync(group)) continue;
    for (const name of readdirSync(group)) scopes.add(join(group, name, 'node_modules', scope));
  }
  for (const dir of scopes) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const root = realpathSync(join(dir, name));
      if (paths.has(name)) assert.equal(root, paths.get(name), 'Unexpected second installation of ' + name);
      scopes.add(dirname(root));
      scopes.add(join(root, 'node_modules', scope));
    }
  }
  console.log('Installed runtime dependencies match reviewed JavaScript and declarations at ' + review.revision);
}
