import { afterEach, expect, it, vi } from 'vitest';
import { initialSignInOptions } from '../../app/_lib/entry-options';
import { GET } from '../../app/connect/private-agent/route';

const makeEnv = vi.hoisted(() => vi.fn());
vi.mock('../../app/_lib/env', () => ({ makeEnv }));
vi.mock('../../src/lib/chain', () => ({ CHAIN_ID: 3432073, CONTRACTS: {}, PERMISSIONLESS_SUBREGISTRIES: {} }));
const host = 'ap1.agenticprimitives.net', origin = 'https://' + host;
const headers = new Headers({ host, cookie: 'private', authorization: 'not-forwarded' });
const gate = { open: vi.fn(), act: vi.fn(), state: vi.fn() };
function fixture() {
  vi.stubEnv('NEXT_PUBLIC_ACCOUNT_FIRST_HOME', '1');
  vi.stubEnv('NEXT_PUBLIC_HOME_ORIGIN', origin);
  const env = { ALLOWED_ISSUER_HOSTS: host, PRIVATE_AGENT_GATE: gate, AUTH_CODES: { take: vi.fn() },
    GOOGLE_CLIENT_ID: 'example', GOOGLE_CLIENT_SECRET: 'private', GOOGLE_REDIRECT_URI: origin + '/oidc/google/callback' };
  makeEnv.mockReturnValue(env);
  return env;
}
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); makeEnv.mockReset(); });

it('supplies just the same two public flags as discovery without any session or network access', async () => {
  const env = fixture();
  for (const google of [true, false]) {
    if (!google) env.GOOGLE_CLIENT_SECRET = '';
    const options = initialSignInOptions(headers);
    expect(options).toStrictEqual({ enabled: true, google });
    expect(options).toEqual(await GET(new Request(origin + '/connect/private-agent')).json());
  }
  for (const call of [...Object.values(gate), env.AUTH_CODES.take]) expect(call).not.toHaveBeenCalled();
});

it('leaves discovery to the broker for unknown hosts, incomplete bindings and outages', () => {
  const env = fixture();
  for (const input of [new Headers(), new Headers({ host: 'other.example' }), new Headers({ host, 'x-forwarded-proto': 'http' })])
    expect(initialSignInOptions(input)).toBeUndefined();
  expect(makeEnv).not.toHaveBeenCalled();
  for (const change of [{ ALLOWED_ISSUER_HOSTS: 'elsewhere.example' }, { PRIVATE_AGENT_GATE: {} }, { PRIVATE_AGENT_GATE: undefined }]) {
    makeEnv.mockReturnValueOnce({ ...env, ...change });
    expect(initialSignInOptions(headers)).toBeUndefined();
  }
  makeEnv.mockImplementation(() => { throw Error('unavailable'); });
  expect(initialSignInOptions(headers)).toBeUndefined();
});
