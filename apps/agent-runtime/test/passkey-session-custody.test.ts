import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession, publishJwks } from '@agenticprimitives/connect';
import type { CanonicalAgentId } from '@agenticprimitives/types';
import { encodeFunctionData, parseAbi } from 'viem';
import { verifyHomeSession } from '../src/custody-oidc.js';

const home = 'https://home.example.test';
const env = {
  BROKER_JWKS_URL: home + '/keys-for-passkey-tests', BROKER_ISS: home, DEMO_SSO_AUD: 'demo-sso',
  CHAIN_ID: '31337', RPC_URL: 'https://chain.example.test/',
};
const person = '0x' + '13'.repeat(20);
const subject = 'eip155:31337:' + person;
const digest = ('0x' + 'af'.repeat(32)) as `0x${string}`;
const signer = await generateBrokerKeypair('ES256');
const jwks = await publishJwks([signer]);
const session = (sub = subject, id: string = digest) => mintAgentSession({
  sub: sub as CanonicalAgentId, iss: home, aud: env.DEMO_SSO_AUD, ttlSeconds: 300,
  principal: { kind: 'passkey', role: 'custody-grade', assurance: 'onchain-confirmed', id },
  assurance: 'onchain-confirmed',
}, signer);

const expectedData = encodeFunctionData({
  abi: parseAbi(['function hasPasskey(bytes32 digest) view returns (bool)']),
  functionName: 'hasPasskey', args: [digest],
});
let active: boolean;
let chainId: string;
let reads: number;
beforeEach(() => {
  active = true;
  chainId = '0x7a69';
  reads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === env.BROKER_JWKS_URL) return Response.json(jwks);
    if (url !== env.RPC_URL) throw new Error('Unexpected endpoint');
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id, result: chainId });
    if (method !== 'eth_call') throw new Error('Unexpected method');
    reads++;
    const held = active && params[0]?.to === person && params[0]?.data === expectedData && params[1] === 'latest';
    return Response.json({ jsonrpc: '2.0', id, result: '0x' + (held ? '1' : '0').padStart(64, '0') });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('runtime Home passkey sessions', () => {
  it('checks current custody for every use of a signed session, including after retirement or loss of the RPC', async () => {
    const token = await session();
    expect(await verifyHomeSession(token, env)).toMatchObject({ ok: true, sa: person });
    active = false;
    expect(await verifyHomeSession(token, env)).toMatchObject({ ok: false, status: 403 });
    active = true;
    expect((await verifyHomeSession(token, env)).ok).toBe(true);
    expect(reads).toBe(3);
    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    expect(await verifyHomeSession(token, env)).toMatchObject({ ok: false, status: 403 });
  });

  it('checks the signed credential against its own account', async () => {
    expect((await verifyHomeSession(await session(subject, '0x' + 'ce'.repeat(32)), env)).ok).toBe(false);
    expect((await verifyHomeSession(await session('eip155:31337:0x' + '42'.repeat(20)), env)).ok).toBe(false);
    expect(reads).toBe(2);
  });

  it('rejects malformed credential IDs and missing or mismatched estate configuration before custody reads', async () => {
    const token = await session();
    for (const patch of [{ CHAIN_ID: undefined }, { CHAIN_ID: '1' }, { RPC_URL: undefined }]) {
      expect((await verifyHomeSession(token, { ...env, ...patch })).ok).toBe(false);
    }
    expect((await verifyHomeSession(await session(subject, digest.slice(0, -2)), env)).ok).toBe(false);
    expect((await verifyHomeSession(await session('not-an-account:' + person), env)).ok).toBe(false);
    chainId = '0x1';
    expect((await verifyHomeSession(token, env)).ok).toBe(false);
    expect(reads).toBe(0);
  });
});
