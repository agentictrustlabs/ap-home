import { afterEach, expect, it, vi } from 'vitest';
import { encodeAbiParameters, namehash, toFunctionSelector, zeroHash, type Address } from 'viem';
import { commonsClaim, claimRefusal } from './commons-claim';

const owner: Address = '0x1111111111111111111111111111111111111111';
const registry: Address = '0x2222222222222222222222222222222222222222';
const subregistry: Address = '0x3333333333333333333333333333333333333333';
const input = { owner, subregistry, chainId: 123, commonsChainId: 123, localRpc: 'https://chain.test', tld: 'me' };
const word = (v: `0x${string}`) => encodeAbiParameters([{ type: 'bytes32' }], [v]);
const address = (v: Address) => encodeAbiParameters([{ type: 'address' }], [v]);
function ledger(changes: Record<string, string> = {}) {
  const data: Record<string, string> = { 'PARENT_NODE()': word(namehash('me')), 'REGISTRY()': address(registry),
    'claimedBy(address)': word(namehash('first.me')), 'owner(bytes32)': address(owner),
    'label(bytes32)': encodeAbiParameters([{ type: 'string' }], ['first']), ...changes };
  const rpc = vi.fn(async (_: unknown, init: RequestInit) => {
    const { id, method, params } = JSON.parse(init.body as string);
    if (method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id, result: '0x7b' });
    const [call, tag] = params;
    const fn = Object.keys(data).find(k => call.data.startsWith(toFunctionSelector(k)))!;
    expect(method).toBe('eth_call');
    expect(tag).toBe('pending');
    expect(call.to).toBe(fn === 'label(bytes32)' || fn === 'owner(bytes32)' ? registry : subregistry);
    return Response.json({ jsonrpc: '2.0', id, result: data[fn] });
  });
  vi.stubGlobal('fetch', rpc);
}
afterEach(() => vi.unstubAllGlobals());

it('verifies the original name from the registrar and current registry owner without a reverse name', async () => {
  ledger();
  expect(await commonsClaim(input)).toEqual({ state: 'claimed', name: 'first.me' });
  expect(await claimRefusal(input)).toMatchObject({ status: 409, detail: expect.stringContaining('first.me') });
});
it('only a confirmed zero claim allows a purchase', async () => {
  ledger({ 'claimedBy(address)': zeroHash });
  expect(await claimRefusal(input)).toBeNull();
  expect(await claimRefusal({ ...input, tld: 'org' })).toMatchObject({ status: 503 });
  expect(await claimRefusal({ ...input, chainId: 456, commonsChainId: 456 })).toMatchObject({ status: 503 });
  ledger({ 'claimedBy(address)': '0x' });
  expect(await claimRefusal(input)).toMatchObject({ status: 503 });
});
it('a transfer or an unverifiable label does not restore eligibility or assert present ownership', async () => {
  const changes: Record<string, string>[] = [{ 'owner(bytes32)': address(registry) }, { 'label(bytes32)': '0x' },
    { 'claimedBy(address)': word(namehash('other.me')) }];
  for (const change of changes) {
    ledger(change);
    expect(await commonsClaim(input)).toEqual({ state: 'claimed' });
    expect(await claimRefusal(input)).toMatchObject({ status: 409 });
  }
});
