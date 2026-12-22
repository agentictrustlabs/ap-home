import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runtimeAgentEnvironment } from '../src/runtime-container';

vi.mock('@cloudflare/containers', () => ({ Container: class {} }));

describe('runtime member distribution', () => {
  const creds = { AP_RUNTIME_ANTHROPIC_API_KEY: 'provider', CLAUDE_CODE_OAUTH_TOKEN: 'token' };
  it('does not give provider credentials to default or explicitly selected stub members', () => {
    for (const env of [creds, { ...creds, AP_RUNTIME_AGENT: 'claude-code-acp', AP_RUNTIME_AGENT_TEST: 'acp-stub-agent' }]) {
      expect(runtimeAgentEnvironment(env, 'TEST')).toEqual({ AP_RUNTIME_AGENT: 'acp-stub-agent' });
    }
  });
  it('limits provider credentials to the selected command, ignoring the general planner key', () => {
    expect(runtimeAgentEnvironment({ AP_RUNTIME_AGENT_TEST: 'claude-code-acp', ANTHROPIC_API_KEY: 'planner', ...creds }, 'TEST'))
      .toEqual({ AP_RUNTIME_AGENT: 'claude-code-acp', ANTHROPIC_API_KEY: 'provider', CLAUDE_CODE_OAUTH_TOKEN: 'token' });
    expect(runtimeAgentEnvironment({ AP_RUNTIME_AGENT: 'unrecognized', ...creds }, 'TEST')).toBeNull();
  });
  it('installs a pinned AP member with no Claude dependencies in the default image', () => {
    const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
    const packages = json('../runtime-container/package-lock.json').packages;
    const member = '@agenticprimitives/runtime-member';
    expect(packages[`node_modules/${member}`].version).toBe(json('../../../agentic.lock.json').packages[member]);
    expect(Object.keys(packages).some((name) => /claude|anthropic/i.test(name))).toBe(false);
    const recipe = readFileSync(new URL('../runtime-container/Dockerfile', import.meta.url), 'utf8');
    expect(recipe).toContain('npm ci');
    expect(recipe).not.toMatch(/claude|anthropic/i);
  });
  it('uses the stub recipe and excludes operator images, credentials and tools from the context', () => {
    const dir = new URL('../runtime-container/', import.meta.url);
    expect(readdirSync(dir).filter((name) => /dockerfile/i.test(name))).toEqual(['Dockerfile']);
    expect(readFileSync(new URL('.dockerignore', dir), 'utf8').trim().split(/\r?\n/))
      .toEqual(['*', '!package.json', '!package-lock.json', '!serve.sh', '!LICENSE']);
    // Private deployment bindings are intentionally excluded from source snapshots.
    const config = new URL('../wrangler.toml', dir);
    if (existsSync(config)) expect(readFileSync(config, 'utf8')).toContain('image = "./runtime-container/Dockerfile"');
  });
  it.skipIf(process.platform === 'win32')('rejects unavailable or unrecognized commands without installing anything', () => {
    const script = fileURLToPath(new URL('../runtime-container/serve.sh', import.meta.url));
    for (const [agent, message] of [['claude-code-acp', 'requires an operator image'], ['unknown', 'Unsupported AP_RUNTIME_AGENT']] as const) {
      const result = spawnSync('/bin/sh', [script], { encoding: 'utf8', env: { PATH: '/nonexistent', AP_RUNTIME_AGENT: agent } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }
  });
});
