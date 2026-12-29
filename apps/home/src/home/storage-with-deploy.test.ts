// A wallet or passkey account set up from an app is deployed WITH its storage permissions: one signature, and the vault
// is ready before the app asks it to keep anything.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('./full-home.ts', import.meta.url), 'utf8');
describe('a device account set up from its private session', () => {
  it('puts the storage permissions in the deployment and stores them before Home leaves the page', () => {
    const steps = ['storageWithDeploy(agent)', 'deployDevice(session, progress, storage.callData)', "login.status !== 'issued'", 'await fetchProfile(token)', 'storage.store(', 'await closePrivateSession(agent)', 'window.location.replace(afterSetup(target))'];
    const at = steps.map((s) => src.lastIndexOf(s));
    expect(at.every((n) => n > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(src).toContain('bootstrapWithPasskey(key, progress, callData, agent)');
    expect(src).toContain('bootstrapWithWallet(address, progress, callData, agent)');
  });
});
