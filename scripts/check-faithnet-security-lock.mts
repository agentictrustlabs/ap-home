// Compare the statement generator's released protocol pins with the candidate M17 profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { completePin, matchesReviewedPin, observeProtocolSource, type ProtocolPin } from './lib/faithnet-security-lock.mts';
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
const options = process.argv.slice(3);
if (options.some(flag => !['--verify-sources', '--require-released'].includes(flag))) throw new Error('unknown standards check option');
const verifySources = options.includes('--verify-sources') || options.includes('--require-released');
function summary(pin?: ProtocolPin) {
  return { present: !!pin, sourceUri: pin?.sourceUri ?? null, sourceDigest: pin?.sourceDigest ?? null,
    securityReferences: pin?.securityBcp ?? [], complete: completePin(pin) };
}
const targets = Object.entries(groups).flatMap(([family, names]) => names.map(id => ({ id, family,
  released: summary(released.targets[id]), candidate: summary(candidate.targets[id]),
  releasedMatchesReviewed: matchesReviewedPin(released.targets[id], candidate.targets[id]) })));
assert.equal(new Set(targets.map(t => t.id)).size, targets.length);
assert.ok(targets.every(t => t.candidate.complete), 'candidate M17 security references incomplete');
const sources = new Set<string>();
if (verifySources) {
  for (const { candidate: pin } of targets) {
    sources.add(pin.sourceUri!);
    for (const ref of pin.securityReferences) sources.add(ref + '.txt');
  }
}
const observations = await Promise.all([...sources].sort().map(observeProtocolSource));
if (verifySources) {
  const digests = new Map(observations.map(s => [s.uri, s.digest]));
  for (const target of targets) assert.equal(digests.get(target.candidate.sourceUri!), target.candidate.sourceDigest, target.id + ': published source differs from review');
}
const releasedMatchesReviewed = targets.filter(t => t.releasedMatchesReviewed).length;
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), registryKitVersion, coreRevision: revision,
  releasedComplete: targets.filter(t => t.released.complete).length, candidateComplete: targets.filter(t => t.candidate.complete).length,
  releasedMatchesReviewed, targets, ...(verifySources ? { observations } : {}) }, null, 2));
if (options.includes('--require-released') && releasedMatchesReviewed !== targets.length) process.exitCode = 1;
