// HOME-integration review item 3: at organization creation the `org.profile` seed ran IN PARALLEL with the interactions
// grant activation. The seed goes through the organization's own agent, which answers 409 "no interactions grant" until
// that grant is stored — so whenever the seed arrived first the new organization was left without its display name.
// The seed now waits for the activation.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {} }));
const { seedNewOrganization } = await import('./onboarding');

/** The organization's agent as the runtime behaves: a profile write before the interactions grant is stored is a 409. */
function orgAgent() {
  let granted = false;
  const writes: string[] = [];
  return {
    writes,
    interactions: async () => { await new Promise((r) => setTimeout(r, 20)); granted = true; return { ok: true as const }; },
    delivery: async () => ({ ok: true as const }),
    profile: async () => { if (!granted) throw new Error('409 no interactions grant'); writes.push('org.profile'); },
  };
}

describe('a new organization\'s profile seed waits for its interactions grant (HOME-integration item 3)', () => {
  it('the seed lands even when the grant activation is the slower of the two', async () => {
    const a = orgAgent();
    await seedNewOrganization({ delivery: a.delivery, interactions: a.interactions, profile: a.profile });
    expect(a.writes).toEqual(['org.profile']);
  });
  it('a failed activation skips the seed (said, not thrown); a failed delivery grant still fails the step', async () => {
    const profile = vi.fn(async () => {});
    await seedNewOrganization({ delivery: async () => ({ ok: true }), interactions: async () => ({ ok: false, error: 'refused' }), profile });
    expect(profile).not.toHaveBeenCalled();
    await expect(seedNewOrganization({ delivery: async () => ({ ok: false, error: 'delivery refused' }), interactions: async () => ({ ok: true }) })).rejects.toThrow('delivery refused');
  });
});
