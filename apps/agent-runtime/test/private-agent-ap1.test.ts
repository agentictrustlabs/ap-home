import { afterEach, expect, it, vi } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';
import { recoverMessageAddress } from 'viem';
import { ap1Signer } from '../src/private-agent-account.js';
import { ap3Settings, faithnetSettings, privateSettings, settings, privateCustodyPort, messageFor, type AccountService } from '../src/private-agent-ap1.js';
import type { Env } from '../src/index.js';
import { realChainEnv } from './helpers/audit-store.js';

const subject = { hash: 'a'.repeat(64), rotation: 0 } as const;
const agent = '0x1111111111111111111111111111111111111111';
const delegate = '0x2222222222222222222222222222222222222222';
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('reconstructs a narrowly scoped approval and refuses stale, extended and substituted requests', async () => {
  const approve = vi.fn(async () => generatePrivateKey());
  const service = { initialSigner: async () => agent, approve } as unknown as AccountService;
  const key = await privateCustodyPort(service)(subject);
  const created = Math.floor(Date.now() / 1000);
  const field = { kind: 'field', displayName: 'Maya', agent, delegate, salt: generatePrivateKey(), created,
    expires: created + 900 } as const;
  const digest = messageFor(subject, field, created);
  await expect(key.sign(digest, { ...field, displayName: 'Other' })).rejects.toThrow();
  await expect(key.sign(digest, { ...field, kind: 'grant', displayName: undefined } as never)).rejects.toThrow();
  await expect(key.sign(digest, { ...field, expires: field.expires + 1 })).rejects.toThrow();
  await expect(key.sign(digest, { ...field, delegate: agent })).rejects.toThrow();
  await expect(key.sign(generatePrivateKey(), field)).rejects.toThrow();
  expect(() => messageFor(subject, field, created + 60)).toThrow();
  expect(approve).not.toHaveBeenCalled();
  await key.sign(digest, field);
  expect(approve).toHaveBeenCalledExactlyOnceWith(subject, field);
});

it('requires the actual estate settings and a durable audit before returning a subject signature', async () => {
  const { env, d, actions } = await realChainEnv();
  const root = generatePrivateKey();
  const worker = { ...env, ESTATE_ID: 'ap1-estate', AKCS_TENANT_ID: 'ap1-estate', DEMO_SSO_AUD: settings.audience,
    FEDERATED_HOME_ORIGIN: settings.issuer, CHAIN_ID: String(settings.chainId), AGENT_ACCOUNT_FACTORY: settings.factory,
    DELEGATION_MANAGER: settings.manager, TIMESTAMP_ENFORCER: settings.enforcers.timestamp,
    ALLOWED_METHODS_ENFORCER: settings.enforcers.allowedMethods, ALLOWED_TARGETS_ENFORCER: settings.enforcers.allowedTargets,
    TOWN_FINALITY: {}, RPC_URL: 'https://example.invalid', A2A_CUSTODY_ROOT_KEY: root,
    A2A_KMS_BACKEND: 'agentic-kms', A2A_RELAYER_KMS_BACKEND: 'agentic-kms', A2A_CUSTODY_KMS_BACKEND: 'local-aes',
    A2A_ALLOW_LOCAL_MASTER_KEY: 'true' } as unknown as Env;
  try {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const name of [...Object.keys(worker),'NODE_ENV']) vi.stubEnv(name, undefined);
    await expect(ap1Signer({ ...worker, ESTATE_ID: 'other' }, subject)).rejects.toThrow();
    await expect(ap1Signer({ ...worker, AUDIT_CHAIN: undefined }, subject)).rejects.toThrow();
    const key = await ap1Signer(worker, subject);
    const raw = generatePrivateKey();
    const signature = await key.sign(raw);
    expect((await recoverMessageAddress({ message: { raw }, signature })).toLowerCase()).toBe(key.cSub.toLowerCase());
    expect(actions()).toEqual(['key-custody.sign']);
    d.failInserts = true;
    await expect(key.sign(raw)).rejects.toThrow();
  } finally { d.sqlite.close(); }
});

it('binds the same email purpose to different estate accounts and rejects unknown deployments', async () => {
  const purpose = { kind: 'email', agent, nonce: '0x' + 'a'.repeat(64), start: 100 } as const;
  expect(privateSettings('ap3-estate')).toBe(ap3Settings);
  expect(privateSettings('ap1-estate')).toBe(settings);
  expect(() => privateSettings('other')).toThrow();
  expect(ap3Settings.chainId).toBe(3436996);
  expect(ap3Settings.issuer).toBe('https://ap3.agenticprimitives.net');
  const sign = (s: typeof settings) => messageFor(subject, { ...purpose, nonce: purpose.nonce as `0x${string}` }, 101, s);
  expect(privateSettings('faithnet')).toBe(faithnetSettings);
  expect(faithnetSettings.chainId).toBe(34348);
  expect(faithnetSettings.issuer).toBe('https://www.faithnet.me');
  expect(new Set([settings, ap3Settings, faithnetSettings].map(sign)).size).toBe(3);
});
