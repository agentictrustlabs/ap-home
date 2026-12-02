// Negative twin for audit 2026-12-02 H-13 (P3-3): the relay pair spends this organization's dispatch grant, routing
// wire and name, so a grant a stranger signed (the A2A gate admits any delegator) is refused before the relay runs.
// The archetype handler's twin is in archetype-skill.test.ts ("REFUSES a grant this host did not sign").
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { ownGrantRefusal } from '../src/a2a-task-do.js';

const ORG = '0x1111111111111111111111111111111111111111';
const STRANGER = '0x5757575757575757575757575757575757575757';

describe('the relay pair runs only under this organization\'s own grant (audit H-13)', () => {
  it('a stranger-signed grant is refused; the organization\'s own passes', () => {
    expect(ownGrantRefusal(STRANGER, ORG, 'archetype.relay')).toEqual({ state: 'failed', error: 'archetype.relay grant must be signed by this agent (delegator mismatch)' });
    expect(ownGrantRefusal(ORG.toUpperCase().replace('0X', '0x'), ORG, 'archetype.relay')).toBeNull();
  });
  it('both relay handlers apply the belt before the relay', () => {
    const src = readFileSync(new URL('../src/a2a-task-do.ts', import.meta.url), 'utf8');
    for (const skill of ['archetype.relay', 'archetype.relayResult']) {
      const at = src.indexOf(`skill: '${skill}',`);
      const handler = src.slice(at, src.indexOf('emitArtifact', at));
      expect(handler, skill).toMatch(new RegExp(`ownGrantRefusal\\(ctx\\.principal, agentSA, '${skill.replace('.', '\\.')}'\\)[\\s\\S]*handleArchetypeRelay`));
    }
  });
});
