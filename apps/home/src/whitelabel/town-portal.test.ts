import { afterEach, describe, expect, it, vi } from 'vitest';

async function townApp(origin?: string) {
  vi.resetModules();
  if (origin === undefined) vi.stubEnv('NEXT_PUBLIC_TOWN_AGENT_ORIGIN', ''); else vi.stubEnv('NEXT_PUBLIC_TOWN_AGENT_ORIGIN', origin);
  const { whitelabel } = await import('./config');
  return whitelabel.relyingApps.find((c) => c.client_id === 'town-app')!;
}
afterEach(() => vi.unstubAllEnvs());

describe("the town portal of this Home's own town", () => {
  it('is accepted, exactly, when the Home is told its town agent', async () => {
    const c = await townApp('https://front-range-town-town-agent.example.workers.dev');
    expect(c.redirect_uris).toContain('https://front-range-town-town-agent.example.workers.dev/connected');
  });
  it('adds nothing when unset, or for an http, pathful or malformed origin', async () => {
    const base = (await townApp()).redirect_uris.length;
    for (const bad of ['http://evil.example', 'https://evil.example/path', 'https://a.example?x=1', 'not a url']) {
      expect((await townApp(bad)).redirect_uris.length).toBe(base);
    }
  });
});
