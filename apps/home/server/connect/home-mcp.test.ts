import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ask = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const act = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const zero = '0x0000000000000000000000000000000000000000';
const origin = 'https://connector.test';

async function configure(url?: string, askKey?: string, actKey?: string) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_HOME_MCP_ORIGIN', url);
  vi.stubEnv('NEXT_PUBLIC_HOME_MCP_DELEGATE', askKey);
  vi.stubEnv('NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE', actKey);
  const { getClient } = await import('../../src/lib/oidc-clients');
  return [getClient('home-mcp'), getClient('home-mcp-act')] as const;
}

async function instructions() {
  const { GET } = await import('../../app/llms.txt/route');
  const { AgentReachFold } = await import('../../src/components/onboarding/AgentReachFold');
  return {
    text: await GET(new Request('https://home.test/llms.txt')).text(),
    markup: renderToStaticMarkup(createElement(AgentReachFold, { name: 'alice.me', agent: ask })),
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected fetch'); }));
  vi.stubEnv('NEXT_PUBLIC_SKILLS_REGISTRY', undefined);
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Home MCP client registration', () => {
  it('omits both clients and connector instructions until configured', async () => {
    expect(await configure()).toEqual([null, null]);
    expect(await configure(origin)).toEqual([null, null]);
    const { text, markup } = await instructions();
    expect(text).toContain('no configured MCP connector');
    expect(text).not.toContain('workers.dev');
    expect(text).not.toContain(origin);
    expect(markup).not.toContain('Add custom connector');
  });

  it('requires a bare HTTPS origin outside local development', async () => {
    for (const url of [undefined, '', 'bad', 'http://example.test', 'https://user@example.test', 'https://home-mcp.invalid',
      origin + '/path', origin + '?q', origin + '#fragment', 'http://localhost:8797', 'https://127.0.0.1:8797']) {
      expect(await configure(url, ask, act), url).toEqual([null, null]);
    }
  });

  it('allows HTTP for explicitly configured loopback development only', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    for (const url of ['http://localhost:8797', 'http://127.0.0.1:8797', 'http://[::1]:8797']) {
      expect((await configure(url, ask))[0]?.redirect_uris).toEqual([url + '/oauth/callback']);
    }
    expect(await configure('http://localhost.example.test', ask, act)).toEqual([null, null]);
  });

  it('requires a valid ask delegate and rejects a shared key regardless of case', async () => {
    for (const key of [undefined, '', '0x1234', '0x' + 'z'.repeat(40), zero]) {
      expect(await configure(origin, key, act)).toEqual([null, null]);
    }
    expect(await configure(origin, ask, ask)).toEqual([null, null]);
    expect(await configure(origin, ask, '0x' + 'A'.repeat(40))).toEqual([null, null]);
  });

  it('isolates the ask registration if the act key is absent or invalid', async () => {
    for (const key of [undefined, '', zero, '0x1234']) {
      const [reader, actor] = await configure(origin, ask, key);
      expect(reader?.delegate).toBe(ask);
      expect(actor).toBeNull();
    }
  });

  it('registers one exact callback per client, keeps templates separate and advertises the registered origin', async () => {
    const [reader, actor] = await configure(origin + '/', ask, act);
    const redirect_uris = [origin + '/oauth/callback'];
    expect(reader).toMatchObject({ redirect_uris, delegate: ask, allowed_delegation_templates: ['ask-as-me'] });
    expect(actor).toMatchObject({ redirect_uris, delegate: act, ask_delegate: ask, allowed_delegation_templates: ['act-as-me'] });
    const { text, markup } = await instructions();
    expect(text).toContain(origin + '/mcp');
    expect(markup).toContain(origin + '/mcp');
  });
});
