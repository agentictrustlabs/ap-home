import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppGrantUpdateError, forgetAppConsent, forgetAppGrant, forgetAppGrantWire, forgetAppPart,
  forgetSupersededWire, setAskEveryTime,
} from './app-grants';

const clientId = 'reader';
const ref = '0x1234';
const mutations = [
  ['ask every time', () => setAskEveryTime('fixture', clientId, true), { askEveryTime: true }],
  ['forget consent', () => forgetAppConsent('fixture', clientId), { forget: true }],
  ['remove ask', () => forgetAppPart('fixture', clientId, 'ask'), { part: 'ask', revoked: true }],
  ['remove vault', () => forgetAppPart('fixture', clientId, 'vault'), { part: 'vault', revoked: true }],
  ['remove older permission', () => forgetSupersededWire('fixture', clientId, ref), { supersededRef: ref, revoked: true }],
  ['remove one act', () => forgetAppGrantWire('fixture', clientId, ref), { ref, revoked: true }],
  ['remove grant', () => forgetAppGrant('fixture', clientId), { revoked: true }],
] as const;

afterEach(() => { vi.unstubAllGlobals(); });

describe('Connected permission list writes', () => {
  it.each(mutations)('%s stops on a conflict without replaying the edit', async (_, edit, fields) => {
    const request = vi.fn().mockResolvedValue(Response.json({ error: 'internal detail' }, { status: 409 }));
    vi.stubGlobal('fetch', request);
    await expect(edit()).rejects.toMatchObject({
      status: 409, message: 'The permission list changed before Home could save this update.',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/connect/app-grants', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ clientId, ...fields }),
    }));
  });

  it('only updates the setting after explicit acknowledgement', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'recognition_required' }, { status: 403 }))
      .mockResolvedValueOnce(new Response('not JSON'))
      .mockResolvedValueOnce(Response.json({ ok: false }))
      .mockRejectedValueOnce(new Error('network interruption'))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', request);
    const turnOff = () => setAskEveryTime('fixture', clientId, false);
    await expect(turnOff()).rejects.toThrow('Sign in again to turn off Ask me every time.');
    for (let attempt = 0; attempt < 3; attempt++) await expect(turnOff()).rejects.toBeInstanceOf(AppGrantUpdateError);
    await expect(turnOff()).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(5);
  });
});
