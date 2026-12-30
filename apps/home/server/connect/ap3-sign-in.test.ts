// Exercise the AP3 Home with its real build settings and a local provider and gate.
import { afterEach, expect, it, vi } from 'vitest';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import { completeLogin } from '@agenticprimitives/connect-auth/google';
import { personHomeAt } from '@ap-home/shared/person-access';
import { privateSignInHomeOf } from '@ap-home/shared/private-agent';
import { initialSignInOptions } from '../../app/_lib/entry-options';
import { GET } from '../../app/connect/private-agent/route';
import { CHAIN_ID } from '../../src/lib/chain';
import { onRequestGet as start } from '../oidc/google/start';
import { onRequestGet as callback } from '../oidc/google/callback';
import { resolveKmsAgent } from '../_lib/kms-resolve';
import type { FnContext } from '../_lib/server-broker';

const makeEnv = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_CHAIN_ID', '3436996');
  return vi.fn();
});
vi.mock('../../app/_lib/env', () => ({ makeEnv }));
vi.mock('../_lib/kms-resolve', () => ({ resolveKmsAgent: vi.fn() }));
vi.mock('@agenticprimitives/connect-auth/google', async orig => ({
  ...await orig<typeof import('@agenticprimitives/connect-auth/google')>(), completeLogin: vi.fn(),
}));

const host = 'ap3.agenticprimitives.net', origin = 'https://' + host;
const agent = '0x1111111111111111111111111111111111111111';
const google = 'https://accounts.google.com';
const callbackUrl = origin + '/oidc/google/callback';
function fixture() {
  vi.stubEnv('NEXT_PUBLIC_ACCOUNT_FIRST_HOME', '1');
  vi.stubEnv('NEXT_PUBLIC_HOME_ORIGIN', origin);
  const codes = new Map<string, string>();
  const gate = {
    state: vi.fn(async () => 'absent'), act: vi.fn(),
    open: vi.fn(async () => ({ agent, method: 'google', expires: Math.floor(Date.now()/1000)+840, session: '0x' + 'a'.repeat(64) })),
  };
  const env = {
    ALLOWED_ISSUER_HOSTS: host, PRIVATE_AGENT_GATE: gate,
    GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', GOOGLE_REDIRECT_URI: callbackUrl,
    AUTH_CODES: {
      put: async (key: string, value: string) => { codes.set(key, value); },
      get: async (key: string) => codes.get(key) ?? null,
      take: async (key: string) => { const v = codes.get(key); codes.delete(key); return v ?? null; },
      delete: async (key: string) => { codes.delete(key); },
    },
  };
  makeEnv.mockReturnValue(env);
  return { gate, env, codes };
}
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

it('offers Google only on the registered AP3 Home with its own callback and complete bindings', async () => {
  const { env } = fixture();
  expect(CHAIN_ID).toBe(3436996);
  expect(privateSignInHomeOf({ ESTATE_ID: 'ap3-estate', CHAIN_ID: String(CHAIN_ID) })?.iss).toBe(origin);
  // AP3 is listed for a person's own records (owner decision 2026-12-30). Estate Member before deployment is a separate switch.
  expect(personHomeAt(origin, CHAIN_ID)?.issuer).toBe('0x8a3d9b8d980030b37cdaddae487d184918d92990');
  const check = async (google: boolean) => {
    const options = initialSignInOptions(new Headers({ host }));
    expect(options).toStrictEqual({ enabled: true, google });
    expect(await GET(new Request(origin + '/connect/private-agent')).json()).toStrictEqual(options);
  };
  await check(true);
  expect(initialSignInOptions(new Headers({ host: 'alias.' + host }))).toBeUndefined();
  env.GOOGLE_REDIRECT_URI = callbackUrl.replace('ap3.', 'ap1.');
  await check(false);
  env.GOOGLE_REDIRECT_URI = callbackUrl;
  env.GOOGLE_CLIENT_SECRET = '';
  await check(false);
});

it('keeps AP3 Google sign-in on hn-town, consuming the callback only once', async () => {
  const { gate, env: fixtureEnv, codes } = fixture();
  const env = fixtureEnv as unknown as FnContext['env'];
  const headers = { 'sec-fetch-site': 'same-origin', 'sec-fetch-user': '?1', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const query = new URLSearchParams({ home: 'personal-v1', aud: 'demo-sso', redirect_uri: origin + '/' });
  const res = await start({ env, request: new Request(origin + '/oidc/google/start?' + query, { headers }) });
  expect(res.status).toBe(302);
  const auth = new URL(res.headers.get('location')!);
  expect(auth.searchParams.get('redirect_uri')).toBe(callbackUrl);
  expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  const response = new URLSearchParams({ state: auth.searchParams.get('state')!, code: 'test', iss: google });
  const finish = () => callback({ env, request: new Request(callbackUrl + '?' + response, {
    headers: { ...headers, 'sec-fetch-site': 'cross-site', cookie },
  }) });
  vi.mocked(completeLogin).mockResolvedValue({
    ok: true, principal: { iss: google, sub: '12345678900', email: 'test@example.test', emailVerified: true, name: null },
  } as Awaited<ReturnType<typeof completeLogin>>);
  vi.mocked(resolveKmsAgent).mockResolvedValue({ ok: true, agentId: toCanonicalAgentId(CHAIN_ID, agent) });
  const first = await finish();
  expect(first.status).toBe(200);
  expect(first.headers.get('set-cookie')).toMatch(/^__Host-ap-private=.*; Secure; HttpOnly; SameSite=Strict$/);
  expect((await finish()).status).toBe(400);
  expect(gate.open).toHaveBeenCalledTimes(1);
  expect(gate.open).toHaveBeenCalledWith(expect.objectContaining({ iss: origin, chainId: CHAIN_ID, agent,
    proof: expect.objectContaining({ kind: 'google', iss: google, rotation: 0 }) }));
  expect(codes.size).toBe(0);
});
