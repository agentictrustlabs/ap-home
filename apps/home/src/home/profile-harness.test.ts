import { beforeEach, describe, expect, it, vi } from 'vitest';

const saveImpactProfile = vi.hoisted(() => vi.fn(async (..._: unknown[]) => undefined));
vi.mock('../profile-store', () => ({ saveImpactProfile }));
vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}) }));
const { saveProfileForm, profileThroughHarness } = await import('./profile-harness');

const ME = `0x${'a'.repeat(40)}` as const;
const session = { token: 't' };
const profile = { v: 1 as const, contact: { firstName: ' Pat ', lastName: '', email: 'pat@example.org', about: 'hi', location: { precision: 'country', country: 'US' } } };
let asked: Array<{ message: string; plan: { steps: Array<{ args: Record<string, string> }> } }>;
const answers = (status: number, body: unknown) => {
  asked = [];
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => { asked.push(JSON.parse(init.body)); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); }));
};
const NONE = { ok: false, code: 'no_harness_agent', error: 'HARNESS_AGENT_SA not configured' };
const save = (over: Record<string, unknown> = {}) => saveProfileForm({ person: ME, profile: { ...profile, contact: { ...profile.contact, ...over } } as never, session });
beforeEach(() => { saveImpactProfile.mockClear(); saveImpactProfile.mockImplementation(async () => undefined); });

describe('saving the profile form', () => {
  it('on an estate with no harness agent the vault write is the save: the whole document, and no error', async () => {
    answers(503, NONE);
    await save();
    expect(saveImpactProfile.mock.calls).toEqual([[ME, profile]]);
  });
  it('with one, the fields then go through the capability, trimmed, blanks and the location left out', async () => {
    answers(200, { reply: { kind: 'done', result: { changed: ['firstName'] } } });
    await save();
    expect(saveImpactProfile).toHaveBeenCalledTimes(1);
    expect(asked[0]!.plan.steps[0]!.args).toEqual({ firstName: 'Pat', email: 'pat@example.org' });
  });
  // The capability reads a change back ("Keep it?") unless every value is in the ask's words: the form's ask carries them.
  it('asks in the person\'s own words: every value it saves is in the message', async () => {
    answers(200, { reply: { kind: 'done', result: { changed: ['firstName'] } } });
    await save();
    const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    for (const v of Object.values(asked[0]!.plan.steps[0]!.args as Record<string, string>)) expect(norm(asked[0]!.message)).toContain(norm(v));
  });
  // Only the runtime's own word that it has no harness agent finishes a save. Everything else is a failed save.
  it.each<[string, number, unknown, string]>([
    ['another 503', 503, { ok: false, error: 'signature verification is not configured' }, 'signature verification is not configured'],
    ['the same words without the code', 503, { ok: false, error: 'HARNESS_AGENT_SA not configured' }, 'HARNESS_AGENT_SA not configured'],
    ['the code on another status', 500, NONE, 'HARNESS_AGENT_SA not configured'],
    ['a signed-out session', 401, { ok: false, error: 'invalid session: expired' }, 'expired'],
    ['a refusal', 200, { reply: { kind: 'refused', error: 'not today' } }, 'not today'],
    ['no answer', 503, 'upstream down', 'unexpected reply nothing'],
  ])('%s fails the save', async (_, status, body, error) => {
    answers(status, body);
    await expect(save()).rejects.toThrow(error);
  });
  it('a vault write that fails is the failure, as it is, and nothing is asked', async () => {
    class VaultKeyUnauthorizedError extends Error {}
    saveImpactProfile.mockRejectedValueOnce(new VaultKeyUnauthorizedError());
    answers(503, NONE);
    await expect(save()).rejects.toBeInstanceOf(VaultKeyUnauthorizedError);
    expect(asked).toEqual([]);
  });
  it.each(['pat', 'pat@', '@example.org', 'pat example.org'])('a bad email (%s) is refused before anything is written', async (email) => {
    answers(503, NONE);
    await expect(save({ email })).rejects.toThrow('give it in full');
    expect(saveImpactProfile).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });
  it.each([{ email: '' }, { email: '  ' }, { email: undefined }])('no email is not a bad one: %j', async (over) => {
    answers(503, NONE);
    await save(over);
    expect(saveImpactProfile).toHaveBeenCalledTimes(1);
  });
  it('without a session there is only the vault write', async () => {
    answers(503, NONE);
    await saveProfileForm({ person: ME, profile: profile as never, session: null });
    expect(saveImpactProfile).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([]);
  });
  it('says the capability did not run, so no caller mistakes it for a receipt', async () => {
    answers(503, NONE);
    expect(await profileThroughHarness({ person: ME, fields: { firstName: 'Pat' }, session })).toEqual({ ok: true, changed: [], harness: false });
  });
});
