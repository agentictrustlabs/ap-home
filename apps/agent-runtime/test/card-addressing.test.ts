import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentNamingClient } from '@agenticprimitives/agent-naming';
import { sha256Digest } from '@agenticprimitives/agent-profile/a2a';
import app from '../src/index';
import * as cardSkills from '../src/live-card-skills';

const agent = '0x1111111111111111111111111111111111111111',
  other = '0x2222222222222222222222222222222222222222';
const path = '/.well-known/agent-card.json',
  host = 'https://studio-org.example.test';
const env = {
  CHAIN_ID: '34348',
  RPC_URL: 'https://rpc.invalid',
  AGENT_NAME_REGISTRY: agent,
  AGENT_NAME_UNIVERSAL_RESOLVER: other,
  A2A_PUBLIC_BASE_DOMAIN: 'example.test',
  DEMO_EDGE_URL: 'https://edge.example.test',
};
const request = (url: string, kv?: { get: ReturnType<typeof vi.fn> }) =>
  app.fetch(new Request(url), { ...env, RELEASED_CARDS: kv } as never);
const fields = (full: Record<string, unknown>) => ({
  agentName: full.agentName,
  agentAddress: full.agentAddress,
  chainId: full.chainId,
  supportedInterfaces: full.supportedInterfaces,
});
const resolve = () =>
  vi
    .spyOn(AgentNamingClient.prototype, 'resolveName')
    .mockImplementation(async (name) => (name === 'studio.org' ? agent : null));
const release = (bytes: string) => ({
  bytes,
  releaseId: 'signed-release',
  digest: sha256Digest(new TextEncoder().encode(bytes)),
});
afterEach(() => vi.restoreAllMocks());

describe('well-known public addressing representation', () => {
  it('returns exactly the canonical live addressing fields on a named host and skips all public discovery reads', async () => {
    resolve();
    const load = vi
      .spyOn(cardSkills, 'readLiveCardSkills')
      .mockResolvedValue([{ id: 'one', name: 'A public skill' }]);
    const kv = { get: vi.fn(async () => null) };
    const short = await request(host + path + '?view=addressing', kv);
    expect(short.status).toBe(200);
    expect(load).not.toHaveBeenCalled();
    const dto = await short.json();
    expect(dto).toEqual({
      agentName: 'studio.org',
      agentAddress: agent,
      chainId: 34348,
      supportedInterfaces: [
        {
          url: 'https://edge.example.test/api/a2a/studio.org',
          protocolBinding: 'JSONRPC',
          protocolVersion: '1.0',
        },
      ],
    });
    expect(short.headers.get('etag')).toBeNull();
    expect(short.headers.get('x-ap-card-digest')).toBeNull();
    const full = await request(host + path, kv);
    expect(load).toHaveBeenCalledTimes(1);
    expect(full.headers.get('etag')).toBeTruthy();
    expect(dto).toEqual(fields((await full.json()) as Record<string, unknown>));
    expect(kv.get.mock.calls).toEqual([['released-card:' + agent], ['released-card:' + agent]]);
  });

  it('projects the actual released bytes, preserving released interface shapes and canonical signatures on the full URL', async () => {
    resolve();
    const load = vi.spyOn(cardSkills, 'readLiveCardSkills');
    const bytes = JSON.stringify(
      {
        name: 'Signed public card',
        agentName: 'studio.org',
        agentAddress: agent,
        chainId: 34348,
        supportedInterfaces: [
          { url: 'https://published.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
          { url: 'https://legacy.example/a2a', protocolBinding: 'JSONRPC' },
        ],
        skills: [{ id: 'released-only' }],
        signatures: [{ protected: 'test' }],
      },
      null,
      2,
    );
    const entry = release(bytes);
    const kv = { get: vi.fn(async () => JSON.stringify(entry)) };
    const short = await request(host + path + '?view=addressing', kv);
    expect(short.status).toBe(200);
    expect(short.headers.get('etag')).toBeNull();
    expect(await short.json()).toEqual(fields(JSON.parse(bytes)));
    const full = await request(host + path, kv);
    expect(await full.text()).toBe(bytes);
    expect(full.headers.get('etag')).toBe('"' + entry.digest + '"');
    expect(load).not.toHaveBeenCalled();
  });

  it('refuses malformed releases and unresolved, generic or ambiguous hosts without falling through to dynamic discovery', async () => {
    const naming = resolve();
    const load = vi.spyOn(cardSkills, 'readLiveCardSkills');
    for (const entry of [
      { bytes: '{}', digest: 'bad' },
      release('not json'),
      release('{}'),
      { ...release('{}'), bytes: '{"changed":true}' },
    ]) {
      expect(
        (await request(host + path + '?view=addressing', { get: vi.fn(async () => JSON.stringify(entry)) }))
          .status,
      ).toBe(500);
    }
    expect((await request(host + path + '?view=addressing', { get: vi.fn(async () => '') })).status).toBe(500);
    const kv = { get: vi.fn() };
    for (const origin of ['https://example.test', 'https://unknown-org.example.test']) {
      expect((await request(origin + path + '?view=addressing', kv)).status).toBe(404);
    }
    naming.mockImplementation(async (name) =>
      name === 'studio.org' ? agent : name === 'studio-org.me' ? other : null,
    );
    expect((await request(host + path + '?view=addressing', kv)).status).toBe(404);
    expect(kv.get).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });
});
