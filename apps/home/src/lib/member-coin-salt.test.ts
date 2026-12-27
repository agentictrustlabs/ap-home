import { expect, it, vi } from 'vitest';

const mint = vi.hoisted(() => ({chainId:34348,call: vi.fn(async () => ({}))}));
vi.mock('viem',async importOriginal=>({
  ...await importOriginal<typeof import('viem')>(),
  createPublicClient: () => ({getChainId:async()=>mint.chainId,call:mint.call}),
}));
import { isOpenMintToken } from './member-coin';

it('checks the connected chain before simulating a test token mint', async()=>{
  const asset='0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89';
  const subject='0x1111111111111111111111111111111111111111';
  const treasury='0x2222222222222222222222222222222222222222';
  const check = ()=>isOpenMintToken(asset,subject,treasury,200000000000n,34348);
  mint.chainId=1;
  expect(await check()).toBe(false);
  expect(mint.call).not.toHaveBeenCalled();
  mint.chainId=34348;
  expect(await check()).toBe(true);
  expect(mint.call).toHaveBeenCalledWith(expect.objectContaining({to:asset,account:subject}));
});
