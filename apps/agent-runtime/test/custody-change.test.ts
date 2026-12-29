// Spec 470. Real ES256 sessions and disposable email signer. No remote reads or writes.
import { afterEach, expect, it, vi } from 'vitest';
import { recoverMessageAddress, type Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { generateBrokerKeypair, mintAgentSession, publishJwks } from '@agenticprimitives/connect';
import { deriveSubjectCustodian } from '../src/custody-oidc.js';
import { privateAgentCustodian } from '../src/private-agent-custodian.js';
import app, { type Env } from '../src/index.js';
import { realChainEnv } from './helpers/audit-store.js';

const ctx: ExecutionContext = { props: {}, waitUntil() {}, passThroughOnException() {} };
const hash = 'ad'.repeat(32), digest = ('0x' + '27'.repeat(32)) as Hex;
const chain = 84532, origin = 'https://home.example.test', rpc = 'https://rpc.example.test';
const agent = '0x2222222222222222222222222222222222222222';
const entryPoint = '0x3333333333333333333333333333333333333333';
const factory = '0x4444444444444444444444444444444444444444';
const policy = '0x5555555555555555555555555555555555555555';
const custody = {
  A2A_KMS_BACKEND: 'agentic-kms', A2A_RELAYER_KMS_BACKEND: 'agentic-kms',
  A2A_CUSTODY_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_MASTER_KEY: 'false',
};
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function testEnv() {
  vi.stubEnv('NODE_ENV', 'test');
  for (const key of [...Object.keys(custody), 'CSRF_SECRET', 'A2A_MASTER_PRIVATE_KEY', 'A2A_ALLOW_LOCAL_ENVELOPE_KEY'])
    vi.stubEnv(key, undefined);
  const local = await realChainEnv();
  const root = generatePrivateKey();
  const expected = await deriveSubjectCustodian({ iss: 'email', sub: hash }, root, { backend: 'local-aes', rotation: 2 });
  const env = {
    ...local.env, ...custody, CHAIN_ID: String(chain), ENTRY_POINT: entryPoint, AGENT_ACCOUNT_FACTORY: factory,
    A2A_CUSTODY_ROOT_KEY: root, CUSTODY_POLICY: policy, BROKER_ISS: origin, BROKER_JWKS_URL: origin + '/jwks-' + crypto.randomUUID(),
    DEMO_SSO_AUD: 'demo-sso', CSRF_SECRET: 'ab'.repeat(32), ALLOWED_ORIGINS: origin, RPC_URL: rpc,
    PAYMASTER: policy, APPROVED_HASH_REGISTRY: policy,
  } as Env;
  await app.fetch(new Request('https://runtime.invalid/auth/csrf'), env, ctx);
  return { ...local, env, expected: expected.cSub };
}

it('uses the same email derivation and audited raw digest signature with no transaction', async () => {
  const { env, d, actions, expected } = await testEnv();
  const remote = vi.fn(async () => { throw Error('no network'); });
  vi.stubGlobal('fetch', remote);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const signer = await privateAgentCustodian(env, { hash, rotation: 2 });
    expect(signer.cSub).toBe(expected);
    expect((await privateAgentCustodian(env, { hash, rotation: 1 })).cSub).not.toBe(expected);
    for (const invalid of [{ hash: 'owner@example.test', rotation: 2 }, { hash, rotation: -1 }, { hash, rotation: 0.5 }])
      await expect(privateAgentCustodian(env, invalid)).rejects.toThrow('private_custody_subject_invalid');
    await expect(signer.sign('0x0')).rejects.toThrow('private_custody_digest_invalid');
    expect(actions()).toEqual([]);
    const signature = await signer.sign(digest);
    expect((await recoverMessageAddress({ message: { raw: digest }, signature })).toLowerCase()).toBe(expected);
    expect(actions()).toEqual(['key-custody.sign']);
    expect(JSON.stringify(signer)).toBe(JSON.stringify({ cSub: expected }));
    d.failInserts = true;
    await expect(signer.sign(digest)).rejects.toThrow(/signature withheld/);
    expect(remote).not.toHaveBeenCalled();
  } finally { d.sqlite.close(); }
});

it('refuses trustee, delegation, recovery, sponsor and generic signature operations before deployment', async () => {
  const { env, d, actions, expected } = await testEnv();
  const key = await generateBrokerKeypair('ES256'), jwks = await publishJwks([key]);
  const session = await mintAgentSession({
    sub: ('eip155:' + chain + ':' + agent) as never, principal: {
      kind: 'oidc', id: 'email#' + hash, assurance: 'onchain-confirmed', role: 'custody-grade',
    },
    rotation: 2, assurance: 'onchain-confirmed', aud: 'demo-sso', iss: origin, ttlSeconds: 60,
  }, key);
  let code = '0x', held = false;
  const rpcMethods = new Set<string>();
  vi.stubGlobal('fetch', async (input: Request | string, opts?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === env.BROKER_JWKS_URL) return Response.json(jwks);
    if (new URL(url).origin !== rpc) throw Error('unapproved request');
    const q = JSON.parse(String(opts?.body ?? (input instanceof Request ? await input.text() : '')));
    rpcMethods.add(q.method);
    let result: unknown;
    if (q.method === 'eth_chainId') result = '0x' + chain.toString(16);
    if (q.method === 'eth_getBlockByNumber') result = { number: '0x8', hash: digest, timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) };
    if (q.method === 'eth_getCode') result = code;
    if (q.method === 'eth_call') {
      const { to, data } = q.params[0];
      if (to.toLowerCase() === factory) result = '0x' + agent.slice(2).padStart(64, '0');
      else if (data === '0xb0d691fe') result = '0x' + entryPoint.slice(2).padStart(64, '0');
      else result = '0x' + (held ? '1' : '0').padStart(64, '0');
    }
    return Response.json({ jsonrpc: '2.0', id: q.id, result });
  });
  async function post(path: string, args: object) {
    const csrf = await app.fetch(new Request('https://runtime.invalid/auth/csrf', { headers: { origin } }), env, ctx);
    const token = (await csrf.json() as { token: string }).token;
    const cookie = csrf.headers.get('set-cookie')!.split(';')[0]!;
    return app.fetch(new Request('https://runtime.invalid' + path, { method: 'POST',
      headers: { origin, cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ session, ...args }),
    }), env, ctx);
  }
  const common = { account: agent, custodyPolicy: policy, quorumSigs: '0x' };
  const recovery = { targetSA: agent, descriptor: { targetSA: agent, salt: digest, custody: { kind: 'kms-subject', rotation: 2 } } };
  const sign = { sender: agent, hash: digest };
  try {
    for (const [route, input] of [
      ['/session/custody-schedule', { ...common, action: 1, args: '0x' }],
      ['/session/custody-apply', { ...common, changeId: '1' }],
      ['/account/build-call-userop', { sender: agent, callData: '0x' }],
      ['/account/submit-call-userop', { userOp: { sender: agent, nonce: '0', preVerificationGas: '0' } }],
      ['/harness/authorize', { delegator: agent, digests: [digest] }],
      ['/custody/oidc/sign', sign], ['/custody/recover-probe', recovery],
    ] as const) {
      const r = await post(route, input);
      expect(await r.json(), route).toMatchObject({ error: 'deployed_account_required' });
      expect(r.status).toBe(409);
    }
    expect(actions()).toEqual([]);
    code = '0x6001';
    expect((await post('/custody/oidc/sign', sign)).status).toBe(403);
    expect((await post('/custody/recover-probe', recovery)).status).toBe(403);
    expect(actions()).toEqual([]);
    held = true;
    const result = await (await post('/custody/oidc/sign', sign)).json() as { signature: Hex };
    expect((await recoverMessageAddress({ message: { raw: digest }, signature: result.signature })).toLowerCase()).toBe(expected);
    expect((await post('/custody/recover-probe', recovery)).status).toBe(200);
    expect(actions()).toEqual(['key-custody.sign', 'key-custody.sign']);
    expect([...rpcMethods].sort()).toEqual(['eth_call', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getCode']);
  } finally { d.sqlite.close(); }
});
