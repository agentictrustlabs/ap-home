import { expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class { constructor(readonly ctx: unknown, readonly env: unknown) {} },
}));
import HomePrivateAgent, { PersonAccessGate } from '../src/private-agent-worker.js';

it('allows only session operations on the Home binding and requires person A2A for records and grants', async () => {
  const act = vi.fn().mockResolvedValue({action:'logout'});
  const interact = vi.fn().mockResolvedValue({op:'personal.record',result:{action:'list',kind:'note',records:[]}});
  const env = {PRIVATE_AGENTS:{getByName:()=>({act,interact})}} as never;
  const home = new HomePrivateAgent({} as never,env);
  const person = new PersonAccessGate({} as never,env);
  const info = { agent: ('0x'+'11'.repeat(20)) as Hex, session: ('0x'+'12'.repeat(32)) as Hex,
    chainId:3432073,iss:'https://ap1.agenticprimitives.net' };
  const command = {action:'list',kind:'note'} as const;
  expect(await home.act({...info,command})).toBeNull();
  expect(await home.act({...info,command:{action:'withdraw',grant:info.session}})).toBeNull();
  expect(act).not.toHaveBeenCalled();
  expect(await person.interact({...info,command:{op:'personal.record',command}})).toMatchObject({op:'personal.record'});
  expect(interact).toHaveBeenCalledTimes(1);
  await home.act({...info,command:{action:'summary'}});
  await home.act({...info,command:{action:'logout'}});
  expect(act).toHaveBeenCalledTimes(2);
});
