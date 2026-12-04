// Read the canonical published definitions for this Faithnet release before proposing any new pins.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { definitionDigest, validateAgentHarnessDefinition } from '@agenticprimitives/capability-claims';
import { runtimeSource } from './lib/faithnet-adapter-census.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const pins = JSON.parse(execFileSync('git', ['show', runtimeSource + ':agentic.lock.json'], { cwd: root, encoding: 'utf8' })).definitions as
  Record<string, { registry: string; context: string; archetype: string; digest: string }>;
if (!Object.keys(pins).length) throw new Error('release has no pinned definitions');
// The corpus checker derives these expected digests from the archived contracts and approved definitions.
const expected = new Map<string, string>();
if (process.argv[2]) {
  const review = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (review.homeRevision !== runtimeSource || !Array.isArray(review.expectedPins) ||
      review.expectedPins.length !== Object.keys(pins).length)
    throw new Error('expected a complete comparison covering this deployed runtime');
  for (const row of review.expectedPins) {
    if (!Object.hasOwn(pins, row.name) || expected.has(row.name) || pins[row.name]!.digest !== row.releasedDigest ||
        !/^0x[a-f0-9]{64}$/.test(row.expectedAdapterOnlyDigest))
      throw new Error('invalid expected digest for ' + row.name);
    expected.set(row.name, row.expectedAdapterOnlyDigest);
  }
}
const published = [];
for (const [name, pin] of Object.entries(pins)) {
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
    ...(expected.size ? { expectedAdapterOnlyDigest: expected.get(name), matchesExpected: expected.get(name) === digest } : {}) });
}
const adapterDeclarationsComplete = published.every(d => d.missing.length === 0);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), runtimeSource, adapterDeclarationsComplete, published }, null, 2));
if (!adapterDeclarationsComplete || published.some(row => row.matchesExpected === false)) process.exitCode = 1;
