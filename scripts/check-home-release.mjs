// Run from the repository root. This check also works in a snapshot without Git or node_modules.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const catalog = 'apps/home/src/evals';
const excluded = /\b(?:cil[-_. /]?commons|cic\.[a-z][\w.-]+|collective[ _-]*impact[ _-]*labs|ai[ _-]*skills[ _-]*commons|ol-(?:fh\d+|smoke-records|chain-panel))\b/i;
const binary = /\.(?:so(?:\.\d+)*|node|dylib|dll|exe|tar|zip|gz|tgz|xz|7z)$/i;
const local = new Set(['.git', '.next', '.wrangler', '.vercel', 'node_modules', 'coverage', 'dist', 'test-results', 'playwright-report', 'artifacts']);
function* files(root, development = false) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name);
    if (development && (local.has(entry.name) || /^\.env|^\.dev\.vars|\.local\.json$/.test(entry.name))) continue;
    if (entry.isDirectory()) yield* files(file, development);
    else if (entry.isFile()) yield file;
    else assert(development, 'Unexpected symlink or special file in release output: ' + file);
  }
}

function checkCatalog(directory = catalog) {
  const digest = createHash('sha256');
  for (const path of [...files(directory)].sort()) {
    const name = relative(directory, path).split(sep).join('/');
    if (['README.md', 'distribution.test.ts'].includes(name)) continue;
    digest.update(name).update('\0').update(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')).update('\0');
  }
  // Review new cases, imports and reports before updating this value.
  assert.equal(digest.digest('hex'), '1e14a1bbe26fd7fbc63b27e61dec9791198cdd351f05f4e597903c4a6af703e1', 'Home evaluation content changed. Review src/evals/README.md.');
}

function scan(root, development = false, distribution = false) {
  let count = 0;
  for (const file of files(root, development)) {
    if (distribution) assert(!relative(root, file).split(sep).some((name) => local.has(name)), 'Local artifact in distribution: ' + file);
    assert(!binary.test(file), 'Review native or compressed files separately: ' + file);
    assert(!excluded.test(file), 'Excluded dataset path: ' + file);
    if (!/\.(?:[cm]?[jt]sx?|html?|mdx?|txt|rsc|jsonc?|map|ya?ml|toml|sh|csv|body|xml|css)$/i.test(file)) continue;
    assert(!excluded.test(readFileSync(file, 'utf8')), 'Excluded dataset reference: ' + file);
    count++;
  }
  assert(count > 0, 'Expected text files in ' + root);
  console.log('Checked ' + count + ' files in ' + root);
}

const [mode, path] = process.argv.slice(2);
if (mode === '--distribution') {
  assert(path, 'Supply an unpacked release directory');
  checkCatalog(join(path, catalog));
  scan(path, false, true);
} else {
  assert(!mode || mode === '--build', 'Expected --build or --distribution DIRECTORY');
  checkCatalog();
  scan('.', true);
  if (mode === '--build') {
    scan('apps/home/.next/server');
    scan('apps/home/.next/static');
  }
}
