// Exercise the workspace's installed modules directly, with no Core aliases.
import { afterEach, expect, it, vi } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';
import { signedApprovalVerifier } from '@agenticprimitives/harness';
import { carriesThirdParty, principalWordsOf } from '@agenticprimitives/orchestration';
import { LocalSecp256k1Signer } from '@agenticprimitives/key-custody/local';
import { createRelayerAccount } from '@agenticprimitives/key-custody/relayer';
import { deriveSubjectCustodian } from '../src/custody-oidc.js';
import { buildAuditSink, type Env } from '../src/index.js';
import { realChainEnv } from './helpers/audit-store.js';

afterEach(() => vi.restoreAllMocks());

it('rejects a verified approval without a usable role list', async () => {
  const approver = '0x' + '1'.repeat(40);
  const binding = {
    mandateRef: 'example', runRef: 'run', stepRef: 'step', toolId: 'sample', capabilityId: 'sample',
    argsDigest: 'args', planDigest: 'plan', obligationKind: 'second-party-approval', obligationIndex: 0, approver,
  };
  const record = { ref: 'approval', approver, obligationIndex: 0, evidence: { signature: 'synthetic' } };
  const verify = async (roles: string[]) => signedApprovalVerifier({
    rolesOf: async () => roles, verifySignature: async () => true,
  }).verify({ record, binding, obligation: { kind: 'second-party-approval', imposedBy: 'test', dischargeableBy: { role: 'steward' } } });
  expect((await verify([])).valid).toBe(false);
  expect((await verify(['steward', ' '])).valid).toBe(false);
  expect((await verify(['steward'])).valid).toBe(true);
});

it('keeps a stored plan step separate from the principal’s instruction', () => {
  const stored = {
    goal: 'Prepare a sample agenda',
    provenance: { planId: 'plan', planHash: 'hash', stepId: 'step', commitmentRef: 'commitment' },
  };
  const intent = JSON.parse(JSON.stringify(stored));
  expect(carriesThirdParty(intent)).toBe(true);
  expect(principalWordsOf(intent)).toBe('');
  expect(intent).toEqual(stored);
  expect(principalWordsOf({ goal: stored.goal })).toBe(stored.goal);
});

const digest = ('0x' + '42'.repeat(32)) as `0x${string}`;
const custodian = (auditSink: ReturnType<typeof buildAuditSink>) =>
  deriveSubjectCustodian({ iss: 'https://issuer.example', sub: 'synthetic' }, generatePrivateKey(), { backend: 'local-aes', auditSink });
const failAudit = /signing audit failed, signature withheld/;

it('returns the subject signature only after a successful audit insert', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { d, env, actions } = await realChainEnv();
  try {
    const actor = await custodian(buildAuditSink(env as Env));
    await expect(actor.sign(digest)).resolves.toMatch(/^0x[0-9a-f]{130}$/i);
    expect(actions()).toEqual(['key-custody.sign']);
    d.failInserts = true;
    await expect(actor.sign(digest)).rejects.toThrow(failAudit);
    expect(actions()).toEqual(['key-custody.sign']);
  } finally {
    d.sqlite.close();
  }
});

function database(changes: () => number) {
  return { prepare: () => ({ bind: () => ({ run: async () => ({ success: true, meta: { changes: changes() } }) }) }) };
}

it('withholds the signature on a missing audit binding or a zero-row acknowledgement', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const env of [{}, { DB: database(() => 0) }]) {
    const waitUntil = vi.fn();
    const actor = await custodian(buildAuditSink(env as Env, { deferVia: { waitUntil } }));
    await expect(actor.sign(digest)).rejects.toThrow(failAudit);
    expect(waitUntil).not.toHaveBeenCalled();
  }
});

it('requires the relay event even after the local signing event was stored', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let writes = 0;
  const auditSink = buildAuditSink({ DB: database(() => ++writes === 2 ? 0 : 1) } as Env);
  const signer = new LocalSecp256k1Signer({ privateKeyHex: generatePrivateKey(), auditSink });
  const relay = await createRelayerAccount(signer, { role: 'sample', auditSink });
  await expect(relay.signMessage({ message: 'test' })).rejects.toThrow(failAudit);
  expect(writes).toBe(2);
  await expect(relay.signMessage({ message: 'test' })).resolves.toMatch(/^0x[0-9a-f]{130}$/i);
  expect(writes).toBe(4);
});

it('keeps the interactions signing audit on its own Worker even with a warm signer in another estate', async () => {
  const { interactionsSessionAccount } = await import('../src/index.js');
  const first = await realChainEnv();
  const next = await realChainEnv();
  const config = { A2A_INTERACTIONS_SESSION_PRIVATE_KEY: generatePrivateKey() };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const ready = await interactionsSessionAccount({ ...first.env, ...config } as Env);
    await ready.signMessage({ message: 'synthetic' });
    expect(first.actions()).toEqual(['key-custody.sign']);
    next.d.failInserts = true;
    const isolated = await interactionsSessionAccount({ ...next.env, ...config } as Env);
    await expect(isolated.signMessage({ message: 'synthetic' })).rejects.toThrow(failAudit);
    expect(first.actions()).toEqual(['key-custody.sign']);
    expect(next.actions()).toEqual([]);
    next.d.failInserts = false;
    await isolated.signMessage({ message: 'synthetic' });
    expect(next.actions()).toEqual(['key-custody.sign']);
  } finally {
    first.d.sqlite.close();
    next.d.sqlite.close();
  }
});
