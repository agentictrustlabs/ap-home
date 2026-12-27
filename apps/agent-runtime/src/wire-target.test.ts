import { describe, expect, it } from 'vitest';
import { encodeAbiParameters } from 'viem';
import { messagingWireTarget } from './wire-target.js';

const ENF = '0x00000000000000000000000000000000000000e1';
const ME = '0x00000000000000000000000000000000000000a1', OTHER = '0x00000000000000000000000000000000000000b2', REGISTRY = '0x00000000000000000000000000000000000000c3';
const wire = (targets: string[]) => ({ caveats: [{ enforcer: ENF, terms: encodeAbiParameters([{ type: 'address[]' }], [targets as `0x${string}`[]]) }] });

describe('messagingWireTarget', () => {
  it('checks a wire that names this agent against this agent, asking no class', async () => {
    let asked = 0;
    expect(await messagingWireTarget(wire([OTHER, ME]), ENF, ME, async () => { asked++; return true; })).toBe(ME);
    expect(asked).toBe(0);
  });
  it('hands over the class target that covers this agent', async () => {
    expect(await messagingWireTarget(wire([OTHER, REGISTRY]), ENF, ME, async (t) => t === REGISTRY)).toBe(REGISTRY);
  });
  it('stays on this agent when no target covers it, the resolver fails, or the wire names none', async () => {
    expect(await messagingWireTarget(wire([OTHER, REGISTRY]), ENF, ME, async () => false)).toBe(ME);
    expect(await messagingWireTarget(wire([REGISTRY]), ENF, ME, async () => { throw new Error('chain'); })).toBe(ME);
    expect(await messagingWireTarget({ caveats: [] }, ENF, ME, async () => true)).toBe(ME);
  });
});
