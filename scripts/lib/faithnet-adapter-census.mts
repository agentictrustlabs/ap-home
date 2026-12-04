// The production Faithnet runtime version 8ea1cda6 uses this ap-home revision.
import { execFileSync } from 'node:child_process';
import { validateAgentHarnessDefinition, definitionDigest, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';

export const censusGate = 'verify-faithnet-adapter-census';
export const runtimeSource = 'db6cf56e24696e7e9eabc28152a621478dcd9b52';

export function releasedAdapterCensus(root: string) {
  const released = (path: string) => JSON.parse(execFileSync('git', ['show', runtimeSource + ':' + path], {
    cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  }));
  const pins = Object.entries(released('agentic.lock.json').definitions as Record<string, { digest: string }>);
  if (!pins.length) throw new Error('released runtime has no approved playbooks');
  const definitions = pins.sort(([a], [b]) => a.localeCompare(b)).map(([name, pin]) => {
    const definition: AgentHarnessDefinitionV1 = released('.agentic/definitions/' + name + '.json');
    const digest = definitionDigest(definition);
    const checked = validateAgentHarnessDefinition(definition);
    if (digest !== pin.digest || !checked.ok)
      throw new Error('invalid released definition for ' + name);
    const missing = (checked.findings ?? []).filter(f => f.code === 'adapter-missing').map(f => f.capability);
    return { name, digest, missing: [...new Set(missing)].sort() };
  });
  return { runtimeSource, definitions, capabilities: [...new Set(definitions.flatMap(d => d.missing))].sort() };
}
