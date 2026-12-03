/**
 * with-name's passkey branch asks "is this signature valid for the account?" through the product's ONE classified
 * verifier (audit 2026-12-02 F7), never the unclassified ERC-1271 call on the account. The chain, the naming read and
 * the verifier are stubbed; the branch's own logic (503 vs 403, pass-through of the verdict) is real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const AGENT = '0x1111111111111111111111111111111111111111';
const DIGEST = `0x${'ab'.repeat(32)}`;
const CHALLENGE = `0x${'cd'.repeat(32)}`;
const SIG = `0x01${'ee'.repeat(64)}`;

const chain = { codeFails: false, readFails: false, reverts: false };
const classified = vi.fn();

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ signer: {} }),
  json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } }),
  resolveOrigin: () => 'https://home.test',
}));
vi.mock('../_lib/recognition', () => ({ withRecognition: (r: Response) => r }));
vi.mock('../../src/lib/kv-indexer', () => ({ recordCredentialFacet: async () => {} }));
vi.mock('../_lib/demo-provenance', () => ({ withDemoMark: (_e: unknown, p: unknown) => p }));
vi.mock('../_lib/signing-credential', () => ({ signingCredential: async () => ({ kind: 'passkey', digest: DIGEST }) }));
vi.mock('@agenticprimitives/connect', async (orig) => ({ ...(await orig<typeof import('@agenticprimitives/connect')>()), mintAgentSession: async () => 'jwt' }));
vi.mock('@agenticprimitives/agent-naming', async (orig) => ({ ...(await orig<typeof import('@agenticprimitives/agent-naming')>()), AgentNamingClient: class { async resolveName() { return AGENT; } } }));
vi.mock('@agenticprimitives/agent-account', async (orig) => ({
  ...(await orig<typeof import('@agenticprimitives/agent-account')>()),
  AgentAccountClient: class {
    async hasPasskey() { return true; }
    async passkeyCount() { return 1; }
  },
}));
vi.mock('@ap-home/shared/classified-signature', () => ({
  verifySignatureClassified: async (client: { getCode(a: unknown): Promise<unknown>; readContract(a: never): Promise<unknown> }, args: unknown, opts: unknown) => {
    classified(args, opts);
    if (chain.readFails) await client.readContract({} as never); // the ERC-1271 read behind the verifier
    return classifiedVerdict.valid;
  },
}));
const classifiedVerdict = { valid: true };
vi.mock('viem', async (orig) => ({
  ...(await orig<typeof import('viem')>()),
  createPublicClient: () => ({
    getCode: async () => { if (chain.codeFails) throw new Error('rpc down'); return '0x6080'; },
    readContract: async () => {
      if (chain.reverts) { const { ContractFunctionRevertedError, ContractFunctionExecutionError } = await orig<typeof import('viem')>(); throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: 'isValidSignature', message: 'invalid signature' }), { abi: [], functionName: 'isValidSignature', contractAddress: AGENT as `0x${string}` }); }
      throw new Error('rpc down');
    },
  }),
}));

import { onRequestPost } from './with-name';

const kv = new Map<string, string>();
const env = { AUTH_CODES: { async get(k: string) { return kv.get(k) ?? null; }, async put(k: string, v: string) { kv.set(k, v); }, async delete(k: string) { kv.delete(k); } } };
const ask = () => onRequestPost({
  request: new Request('https://home.test/connect/with-name', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'alice', kind: 'passkey', aud: 'app', credentialIdDigest: DIGEST, challenge: CHALLENGE, signature: SIG }),
  }),
  env,
} as never);

beforeEach(() => {
  chain.codeFails = false; chain.readFails = false; chain.reverts = false; classifiedVerdict.valid = true; classified.mockClear();
  kv.clear(); kv.set(`pkchallenge:${CHALLENGE}`, '1');
});

describe('with-name passkey branch uses the classified verifier', () => {
  it('a valid signature passes through the classified verifier and issues a session', async () => {
    const r = await ask();
    expect(r.status).toBe(200);
    expect(classified).toHaveBeenCalledTimes(1);
    expect(classified.mock.calls[0][0]).toMatchObject({ signer: AGENT, digest: CHALLENGE, signature: SIG });
  });

  it('NEGATIVE TWIN: an invalid signature is 403, not a session', async () => {
    classifiedVerdict.valid = false;
    const r = await ask();
    expect(r.status).toBe(403);
    expect(((await r.json()) as { token?: string }).token).toBeUndefined();
  });

  it('an unreadable chain (code read fails) is 503, never 403', async () => {
    chain.codeFails = true;
    const r = await ask();
    expect(r.status).toBe(503);
    expect(classified).not.toHaveBeenCalled();
  });

  it('a failed verify read is also 503, never 403', async () => {
    chain.readFails = true; classifiedVerdict.valid = false;
    expect((await ask()).status).toBe(503);
  });
  it('a REVERT from the account is its answer — 403, not 503 (the chain was read)', async () => {
    chain.readFails = true; chain.reverts = true; classifiedVerdict.valid = false;
    expect((await ask()).status).toBe(403);
  });
});
