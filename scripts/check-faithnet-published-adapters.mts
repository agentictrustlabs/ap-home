// Read the canonical published definitions for this Faithnet release before proposing any new pins.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { definitionDigest, validateAgentHarnessDefinition } from '@agenticprimitives/capability-claims';
import { runtimeSource } from './lib/faithnet-adapter-census.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const pins = JSON.parse(execFileSync('git', ['show', runtimeSource + ':agentic.lock.json'], { cwd: root, encoding: 'utf8' })).definitions as
  Record<string, { registry: string; context: string; archetype: string; digest: string }>;
if (!Object.keys(pins).length) throw new Error('release has no pinned definitions');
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
  published.push({ name, source: url.href, releasedDigest: pin.digest, publishedDigest: digest, missing });
}
const adapterDeclarationsComplete = published.every(d => d.missing.length === 0);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), runtimeSource, adapterDeclarationsComplete, published }, null, 2));
if (!adapterDeclarationsComplete) process.exitCode = 1;
