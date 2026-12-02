// Negative twin for audit 2026-12-02 H-13 (P3-3): the relay pair spends this organization's dispatch grant, routing
// wire and name, so a grant a stranger signed (the A2A gate admits any delegator) is refused before the relay runs.
// The archetype handler's twin is in archetype-skill.test.ts ("REFUSES a grant this host did not sign").
import { describe, it, expect } from 'vitest';
import { ownGrantRefusal, ownGrantByDefault, ACCEPTS_OTHER_DELEGATORS } from '../src/a2a-task-do.js';

const ORG = '0x1111111111111111111111111111111111111111';
const STRANGER = '0x5757575757575757575757575757575757575757';

describe('the relay pair runs only under this organization\'s own grant (audit H-13)', () => {
  it('a stranger-signed grant is refused; the organization\'s own passes', () => {
    expect(ownGrantRefusal(STRANGER, ORG, 'archetype.relay')).toEqual({ state: 'failed', error: 'archetype.relay grant must be signed by this agent (delegator mismatch)' });
    expect(ownGrantRefusal(ORG.toUpperCase().replace('0X', '0x'), ORG, 'archetype.relay')).toBeNull();
  });
  it('a handler not named as accepting other delegators — the relay pair, or one registered tomorrow — never runs under a stranger\'s grant (audit H-13 review)', async () => {
    let ran = 0;
    const handler = (skill: string) => ({ skill, handle: async () => { ran++; return { state: 'completed' as const }; } });
    const wrapped = ownGrantByDefault([handler('archetype.relay'), handler('archetype.relayResult'), handler('some.new.skill'), handler('messaging.deliver')] as never, ORG);
    const ctx = (principal: string) => ({ principal }) as never;
    for (const h of wrapped.slice(0, 3)) {
      expect(await h.handle(ctx(STRANGER))).toEqual({ state: 'failed', error: `${h.skill} grant must be signed by this agent (delegator mismatch)` });
    }
    expect(ran).toBe(0);
    for (const h of wrapped.slice(0, 3)) expect(await h.handle(ctx(ORG))).toEqual({ state: 'completed' });
    // The named option: a delivery takes the sender's own grant.
    expect(ACCEPTS_OTHER_DELEGATORS.has('messaging.deliver')).toBe(true);
    expect(await wrapped[3]!.handle(ctx(STRANGER))).toEqual({ state: 'completed' });
    expect(ran).toBe(4);
  });
});
