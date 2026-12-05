// Read the canonical published definitions for this Faithnet release before proposing any new pins.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { definitionDigest, validateAgentHarnessDefinition } from '@agenticprimitives/capability-claims';
import { runtimeSource } from './lib/faithnet-adapter-census.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const [reviewPath, releaseArg, releaseCommit] = process.argv.slice(2);
if (releaseArg && (releaseArg !== '--release' || !/^[a-f0-9]{40}$/.test(releaseCommit ?? ''))) throw new Error('expected --release and the full deployed commit');
if (process.argv.slice(2).length > 3) throw new Error('unexpected arguments');
const revision = releaseCommit ?? runtimeSource;
type DefinitionPin = { registry: string; context: string; archetype: string; digest: string };
function fromGit(rev: string, path: string) {
  return JSON.parse(execFileSync('git', ['show', rev + ':' + path], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
}
const pins: Record<string, DefinitionPin> = fromGit(revision, 'agentic.lock.json').definitions;
if (!Object.keys(pins).length) throw new Error('release has no pinned definitions');
const expected = new Map<string, string>();
if (reviewPath) {
  const review = JSON.parse(readFileSync(reviewPath, 'utf8'));
  if (!/^[a-f0-9]{40}$/.test(review.homeRevision) || !Array.isArray(review.expectedPins) ||
      review.expectedPins.length !== Object.keys(pins).length) throw new Error('expected a complete comparison for the released definitions');
  const before: Record<string, DefinitionPin> = fromGit(review.homeRevision, 'agentic.lock.json').definitions;
  for (const row of review.expectedPins) {
    const pin = pins[row.name];
    const base = before[row.name];
    if (!pin || !base || expected.has(row.name) || base.digest !== row.releasedDigest ||
        pin.registry !== base.registry || pin.context !== base.context || pin.archetype !== base.archetype ||
        ![row.releasedDigest, row.expectedAdapterOnlyDigest].includes(pin.digest) ||
        !/^0x[a-f0-9]{64}$/.test(row.expectedAdapterOnlyDigest)) throw new Error('unreviewed pin or registry identity for ' + row.name);
    expected.set(row.name, row.expectedAdapterOnlyDigest);
  }
}
const published = [];
for (const [name, pin] of Object.entries(pins)) {
  const approved = fromGit(revision, '.agentic/definitions/' + name + '.json');
  if (definitionDigest(approved) !== pin.digest || !validateAgentHarnessDefinition(approved).ok)
    throw new Error(name + ' released definition differs from its approval');
  const url = new URL('/context/contexts/' + encodeURIComponent(pin.context) + '/archetypes/' +
    encodeURIComponent(pin.archetype) + '/definition', pin.registry);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(name + ' registry returned ' + response.status);
  const { definition, digest } = await response.json();
  if (definitionDigest(definition) !== digest || definition.archetypeId !== 'skill:archetypes/' + pin.archetype)
    throw new Error(name + ' registry identity or digest mismatch');
  const result = validateAgentHarnessDefinition(definition);
  if (!result.ok) throw new Error(name + ' failed validation');
  const missing = (result.findings ?? []).filter(f => f.code === 'adapter-missing').map(f => f.capability);
  published.push({ name, source: url.href, releasedDigest: pin.digest, publishedDigest: digest, missing,
    ...(expected.size ? { expectedAdapterOnlyDigest: expected.get(name), matchesExpected: expected.get(name) === digest, approvedMatchesExpected: expected.get(name) === pin.digest } : {}) });
}
const adapterDeclarationsComplete = published.every(d => d.missing.length === 0);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), runtimeSource: revision, adapterDeclarationsComplete, published }, null, 2));
if (!adapterDeclarationsComplete || published.some(row => row.matchesExpected === false || row.approvedMatchesExpected === false)) process.exitCode = 1;
