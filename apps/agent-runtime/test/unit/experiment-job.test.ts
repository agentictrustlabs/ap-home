import { describe, expect, it } from 'vitest';
import { validateOutcomeGold } from '../../src/experiment-job.js';
describe('outcome gold for an authored set', () => {
  it('accepts gold for this set and refuses gold for another digest, an unknown case, or a bad plan — each by name', () => {
    const dg = 'sha256:' + '1'.repeat(64);
    const ids = new Set(['i1', 'i2']);
    expect(validateOutcomeGold({ type: 'ap.outcome-gold.v1', replaySetDigest: dg, cases: { i1: { plan: ['venue.room.capacity'] }, i2: { plan: [], missing: ['https://x#A'] } } }, dg, ids)).toMatchObject({ ok: true });
    expect(validateOutcomeGold({ type: 'ap.outcome-gold.v1', replaySetDigest: `sha256:${'0'.repeat(64)}`, cases: {} }, dg, ids)).toMatchObject({ ok: false, error: expect.stringContaining('gold for sha256:0') });
    expect(validateOutcomeGold({ type: 'ap.outcome-gold.v1', replaySetDigest: dg, cases: { zz: { plan: [] } } }, dg, ids)).toMatchObject({ ok: false, error: 'outcomeGold: zz is not a case of this set' });
    expect(validateOutcomeGold({ type: 'ap.outcome-gold.v1', replaySetDigest: dg, cases: { i1: { plan: 'x' } } }, dg, ids)).toMatchObject({ ok: false, error: expect.stringContaining('plan must be a list') });
  });
});
