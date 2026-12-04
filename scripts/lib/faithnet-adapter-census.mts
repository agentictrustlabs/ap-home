// The production Faithnet runtime version 8c8c1de8 uses this ap-home revision.
import { execFileSync } from 'node:child_process';
import { validateAgentHarnessDefinition, definitionDigest, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';

export const censusGate = 'verify-faithnet-adapter-census';
export const runtimeSource = '24a3db9480c544ad1ca771d598a7c1538d860ee3';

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
