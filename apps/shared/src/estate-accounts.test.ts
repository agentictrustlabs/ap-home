import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Address } from 'viem';
import { EstateAccountClient, previousFactoriesOf } from './estate-accounts';

const OLD = `0x${'01'.repeat(20)}` as Address, NEW = `0x${'02'.repeat(20)}` as Address, AT_OLD = `0x${'a1'.repeat(20)}`, AT_NEW = `0x${'a2'.repeat(20)}`;
const person = { custodians: [`0x${'cc'.repeat(20)}` as Address], salt: 0n };
/** A chain that answers each factory's address question and says which addresses have code. */
const chain = (withCode: string[], down = false) => vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init: { body: string }) => {
  const asked = JSON.parse(init.body); const one = (q: { id: number; method: string; params: never[] }) => {
    if (down && q.method === 'eth_getCode') return { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: 'down' } };
    const p = q.params[0] as unknown; const result = q.method === 'eth_getCode' ? (withCode.includes(String(p).toLowerCase()) ? '0x6001' : '0x')
      : `0x${'00'.repeat(12)}${((p as { to: string }).to.toLowerCase() === OLD ? AT_OLD : AT_NEW).slice(2)}`;
    return { jsonrpc: '2.0', id: q.id, result };
  };
  return new Response(JSON.stringify(Array.isArray(asked) ? asked.map(one) : one(asked)), { headers: { 'content-type': 'application/json' } });
}));
const client = (previousFactories?: Address[]) => new EstateAccountClient({ rpcUrl: 'https://chain.test', chainId: 1, entryPoint: NEW, factory: NEW, previousFactories });
afterEach(() => vi.unstubAllGlobals());

describe('whose account is this credential’s, after the estate changed factories', () => {
  it('is the one that exists under the earlier factory', async () => {
    chain([AT_OLD]);
    expect((await client([OLD]).getAddressForAgentAccount(person)).toLowerCase()).toBe(AT_OLD);
  });
  it('is the current factory’s when there is none, and on an estate that never changed', async () => {
    chain([]);
    expect((await client([OLD]).getAddressForAgentAccount(person)).toLowerCase()).toBe(AT_NEW);
    chain([AT_OLD]);
    expect((await client().getAddressForAgentAccount(person)).toLowerCase()).toBe(AT_NEW);
  });
  it('is not guessed when the chain cannot be read', async () => {
    chain([AT_OLD], true);
    await expect(client([OLD]).getAddressForAgentAccount(person)).rejects.toThrow();
  });
  it('a setting that is not an address is an error', () => {
    expect(previousFactoriesOf(` ${OLD}, `)).toEqual([OLD]);
    expect(previousFactoriesOf(undefined)).toEqual([]);
    expect(() => previousFactoriesOf('0x12')).toThrow('not an address');
  });
});
