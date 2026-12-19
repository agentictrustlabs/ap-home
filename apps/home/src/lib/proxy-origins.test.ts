import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onRequestPost } from '../../server/connect/runtime-pair';

type Rewrite = { source: string; destination: string; has?: { type: string; value: string }[] };
async function rewrites(): Promise<Rewrite[]> {
  const { default: config } = await import('../../next.config.mjs');
  return config.rewrites();
}

beforeEach(() => {
  vi.resetModules();
  for (const name of ['DEMO_A2A_URL', 'DEMO_MCP_URL', 'DEMO_EDGE_URL', 'MYORGWALLET_ISSUER_URL', 'NEXT_PUBLIC_DEMO_EDGE_ORIGIN', 'NEXT_PUBLIC_HOME_MCP_ORIGIN']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Home service destinations', () => {
  it('keeps an unconfigured Home off other operators’ services', async () => {
    const routes = await rewrites();
    const general = routes.filter((r) => !r.has);
    expect(general.map((r) => r.source)).toEqual(['/a2a/mcp/:path*', '/wallet-agent/:handle']);
    for (const r of general) expect(new URL(r.destination).hostname).toBe('edge.invalid');
    for (const r of routes.filter((r) => r.has)) expect(r.has).toContainEqual({ type: 'host', value: expect.any(String) });
    expect((await import('./domain')).DEMO_EDGE_ORIGIN_DEFAULT).toBe('https://edge.invalid');
    expect((await import('./domain')).HOME_MCP_ORIGIN).toBeUndefined();
  });

  it('uses only the configured destinations and routes MCP through the edge first', async () => {
    vi.stubEnv('DEMO_A2A_URL', 'https://runtime.test/');
    vi.stubEnv('DEMO_MCP_URL', 'https://vault.test/');
    vi.stubEnv('DEMO_EDGE_URL', 'https://edge.test/');
    vi.stubEnv('MYORGWALLET_ISSUER_URL', 'https://issuer.test/');
    vi.stubEnv('NEXT_PUBLIC_DEMO_EDGE_ORIGIN', 'https://pair.test/');
    vi.stubEnv('NEXT_PUBLIC_HOME_MCP_ORIGIN', 'https://connector.test/');
    const routes = await rewrites();
    const index = (path: string) => routes.findIndex((r) => r.source === path);
    const dest = (path: string) => routes[index(path)]?.destination;
    expect(index('/a2a/mcp/:path*')).toBeLessThan(index('/a2a/:path*'));
    expect(dest('/a2a/mcp/:path*')).toBe('https://edge.test/mcp/:path*');
    expect(dest('/a2a/:path*')).toBe('https://runtime.test/:path*');
    expect(dest('/mcp-bind/:path*')).toBe('https://vault.test/:path*');
    expect(dest('/wallet-agent/:handle')).toBe('https://edge.test/api/a2a/:handle');
    for (const operation of ['status', 'configuration', 'register']) {
      expect(dest('/wallet-issuer/' + operation)).toBe('https://issuer.test/issuer/' + operation);
    }
    expect(dest('/wallet-issuer/a2a')).toBe('https://issuer.test/a2a');
    expect((await import('./domain')).DEMO_EDGE_ORIGIN_DEFAULT).toBe('https://pair.test');
    expect((await import('./domain')).HOME_MCP_ORIGIN).toBe('https://connector.test');
  });

  it('only an explicit edge opt-out permits local MCP traffic through the general runtime route', async () => {
    vi.stubEnv('DEMO_A2A_URL', 'http://127.0.0.1:8787');
    expect((await rewrites()).find((r) => r.source === '/a2a/mcp/:path*')?.destination).toBe('https://edge.invalid/mcp/:path*');
    vi.resetModules();
    vi.stubEnv('DEMO_EDGE_URL', '');
    const routes = await rewrites();
    expect(routes.some((r) => r.source === '/a2a/mcp/:path*')).toBe(false);
    expect(routes.find((r) => r.source === '/a2a/:path*')?.destination).toBe('http://127.0.0.1:8787/:path*');
  });
});

const pair = (move: 'claim' | 'take', custody?: string) => onRequestPost(move, {
  request: new Request('https://home.test/connect/runtime-pair', {
    method: 'POST', body: JSON.stringify({ code: 'test', address: 'fixture' }),
  }),
  env: { A2A_CUSTODY_URL: custody },
});

describe('runtime pairing', () => {
  it('refuses to forward a pairing code when the selected runtime is missing or blank', async () => {
    expect((await pair('claim')).status).toBe(503);
    vi.stubEnv('DEMO_A2A_URL', 'https://runtime.test');
    expect((await pair('take', ' ')).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('prefers a configured custody URL and otherwise uses the configured general runtime', async () => {
    vi.stubEnv('DEMO_A2A_URL', 'https://runtime.test/');
    expect((await pair('claim', 'https://custody.test/')).status).toBe(200);
    expect((await pair('take')).status).toBe(200);
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://custody.test/runtime/pair/claim', expect.any(Object));
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://runtime.test/runtime/pair/take', expect.any(Object));
  });
});
