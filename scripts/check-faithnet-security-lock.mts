// Compare the statement generator's released protocol pins with the candidate M17 profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { STANDARDS_LOCK_FILE } from './aims-statement.mts';
if (!process.argv[2]) throw new Error('expected the Ring 0 checkout');
const core = resolve(process.argv[2]);
const root = fileURLToPath(new URL('../', import.meta.url));
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: core, encoding: 'utf8' }).trim();
const committed = (path: string) => execFileSync('git', ['show', revision + ':' + path], { cwd: core, encoding: 'utf8' });
const candidate = JSON.parse(committed('docs/standards-lock.json'));
const released = JSON.parse(readFileSync(join(root, STANDARDS_LOCK_FILE), 'utf8'));
const registryKitVersion = JSON.parse(readFileSync(join(root, 'node_modules/@agenticprimitives/registry-kit/package.json'), 'utf8')).version;
const groups = {
  identity: ['aims', 'wimse-identifier', 'wimse-http-sig', 'wimse-credentials', 'rfc9421'],
  authorization: ['authzen-1', 'authzen-coaz', 'authzen-coaz-mcp', 'authzen-aarp'],
  tokenExchange: ['rfc8693', 'rfc9449'],
  signals: ['ssf-1', 'caep-1'],
};
interface Pin { sourceUri?: string; sourceDigest?: string; securityBcp?: string[] }
function summary(pin?: Pin) {
  return { present: !!pin, sourceDigest: pin?.sourceDigest ?? null, securityReferences: pin?.securityBcp ?? [],
    complete: Boolean(pin?.sourceUri && /^sha256:[0-9a-f]{64}$/.test(pin.sourceDigest ?? '') && pin.securityBcp?.length) };
}
const targets = Object.entries(groups).flatMap(([family, names]) => names.map(id => ({ id, family,
  released: summary(released.targets[id]), candidate: summary(candidate.targets[id]) })));
assert.equal(new Set(targets.map(t => t.id)).size, targets.length);
assert.ok(targets.every(t => t.candidate.complete), 'candidate M17 security references incomplete');
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), registryKitVersion, coreRevision: revision,
  releasedComplete: targets.filter(t => t.released.complete).length, candidateComplete: targets.filter(t => t.candidate.complete).length, targets }, null, 2));
