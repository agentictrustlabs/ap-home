// D-P0-1. Exercise the actual routes with an already authenticated bridge,
// a synthetic custodian and a deterministic local account prediction.
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app, { assertSubjectSaStable, type Env } from '../src/index.js';

const doubles = vi.hoisted(() => ({
  predict: vi.fn(), derive: vi.fn(), store: vi.fn(),
}));
vi.mock('viem', async load => ({
  ...await load<typeof import('viem')>(),
  createPublicClient: () => ({ getChainId: async () => 31337, getBlockNumber: async () => 1n,
    request: async () => '0x6000', readContract: async () => true }),
}));
vi.mock('../src/bridge-hmac.js', async load => ({
  ...await load<typeof import('../src/bridge-hmac.js')>(), verifyBridgeCall: async () => ({ ok:true }),
}));
vi.mock('../src/custody-oidc.js', async load => ({
  ...await load<typeof import('../src/custody-oidc.js')>(), deriveSubjectCustodian: doubles.derive,
}));
vi.mock('../src/fed-token.js', async load => ({
  ...await load<typeof import('../src/fed-token.js')>(), storeFederatedToken: doubles.store,
}));
// Installation readiness is checked separately by production-keys.test.ts.
vi.mock('../src/production-keys.js', async load => ({
  ...await load<typeof import('../src/production-keys.js')>(), productionKeysReady: () => true,
}));
vi.mock('@agenticprimitives/agent-account', async load => ({
  ...await load<typeof import('@agenticprimitives/agent-account')>(),
  AgentAccountClient: class {
    getAddressForAgentAccount = doubles.predict;
    submitDeployUserOp = vi.fn();
    submitCallUserOp = vi.fn();
  },
}));

const address = (digit: string) => '0x' + digit.repeat(40);
const person = { iss: 'https://issuer.invalid', sub: 'synthetic-person' };
const account = address('a');
const key = 'oidc-sa:31337:' + address('b') + ':' +
  createHash('sha256').update(person.iss + '\0' + person.sub).digest('hex');

function context(prior: string | null) {
  const get = vi.fn(async (k: string) => k === key ? prior : null);
  const put = vi.fn();
  const env = {
    ESTATE_STAGE: 'production', CHAIN_ID: '31337', RPC_URL: 'https://synthetic.invalid', AGENT_ACCOUNT_FACTORY: address('B'),
    A2A_CUSTODY_KMS_BACKEND: 'local-aes', A2A_CUSTODY_BRIDGE_SECRET: 'test-stub',
    ALLOWED_ORIGINS: 'https://broker.invalid', SUBJECT_SA_MAP: { get, put }, FED_TOKENS: {},
  } as unknown as Env;
  const post = (route: string, body: object) => app.fetch(new Request('https://runtime.invalid/custody/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), env);
  return { env, get, put, post };
}

describe('production OIDC identity continuity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    doubles.derive.mockResolvedValue({ cSub: address('c') });
    doubles.predict.mockResolvedValue(account);
  });

  it('returns the approved account and preserves the exact scoped inventory key', async () => {
    const { get, put, post } = context(address('A'));
    const res = await post('oidc/resolve', person);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ agent: account, agentId: 'eip155:31337:' + account });
    expect(get).toHaveBeenCalledWith(key);
    expect(put).not.toHaveBeenCalled();
  });

  it('denies a missing, corrupted or changed binding on both paths before token storage or enrollment', async () => {
    for (const prior of [null, '', address('0'), address('d')]) {
      const { post, put } = context(prior);
      for (const route of ['oidc/resolve', 'youversion/store-token']) {
        const res = await post(route, { ...person, access_token:'synthetic-response', appKey:'app' });
        expect(res.status).toBe(prior === null ? 503 : 409);
        const body = await res.text();
        for (const value of [person.sub, person.iss, 'synthetic-response', account, address('d'), key]) {
          expect(body).not.toContain(value);
        }
      }
      expect(put).not.toHaveBeenCalled();
      expect(doubles.store).not.toHaveBeenCalled();
    }
  });

  it('stops on a failed read or a changed scope, with no repair on login', async () => {
    const { env, get, put, post } = context(account);
    get.mockRejectedValueOnce(new Error('synthetic-private-detail'));
    const response = await post('oidc/resolve', person);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('synthetic-private-detail');
    for (const change of [{ CHAIN_ID:'31338' }, { CHAIN_ID:'031337' }, { AGENT_ACCOUNT_FACTORY:address('c') },
      { AGENT_ACCOUNT_FACTORY:address('0') }, { SUBJECT_SA_MAP:undefined }]) {
      await expect(assertSubjectSaStable({ ...env, ...change }, person.iss, person.sub, account)).rejects.toThrow();
    }
    await expect(assertSubjectSaStable(env,person.iss,person.sub,address('0'))).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('checks rotation predictions against the same binding and rejects invalid input before derivation', async () => {
    const { post, put } = context(account);
    for (const patch of [{ rotation:-1 }, { rotation:1.5 }, { rotation:'0' }, { sub:'a\0b' }, { iss:7 }]) {
      expect((await post('oidc/resolve', { ...person, ...patch })).status).toBe(400);
    }
    expect(doubles.derive).not.toHaveBeenCalled();
    doubles.predict.mockResolvedValueOnce(address('e'));
    expect((await post('oidc/resolve', { ...person, rotation:1 })).status).toBe(409);
    expect(put).not.toHaveBeenCalled();
    expect((await post('youversion/store-token', { ...person, access_token:'synthetic-response', appKey:'app' })).status).toBe(200);
    expect(doubles.store).toHaveBeenCalledOnce();
  });
});
