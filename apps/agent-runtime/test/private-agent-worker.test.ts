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

it('keeps Ask on the internal service and refuses unsolicited notes or substituted identifiers', async () => {
  const interact = vi.fn();
  const env = { PRIVATE_AGENTS: { getByName: () => ({ interact }) } } as never;
  const home = new HomePrivateAgent({} as never, env);
  const service = new PersonAccessGate({} as never, env);
  const info = { agent: ('0x' + '11'.repeat(20)) as Hex, session: ('0x' + '12'.repeat(32)) as Hex,
    chainId: 3432073, iss: 'https://ap1.agenticprimitives.net' };
  const requestId = crypto.randomUUID();
  const begin = { op: 'ask.begin', requestId } as const;
  expect('interact' in home).toBe(false);
  expect(await service.interact({ ...info, command: { ...begin, owner: info.agent } } as never)).toBeNull();
  expect(interact).not.toHaveBeenCalled();
  const response = { op: 'ask.begin', assignment: null, expires: Math.floor(Date.now() / 1000) + 300 };
  interact.mockResolvedValueOnce(response);
  expect(await service.interact({ ...info, command: begin })).toEqual(response);
  interact.mockResolvedValueOnce({ ...response, note: { title: 'Unexpected', body: 'Do not disclose' } });
  expect(await service.interact({ ...info, command: begin })).toBeNull();
  const stage = { op: 'ask.stage', requestId, proposalId: crypto.randomUUID(), playbookDigest: info.session,
    record: { kind: 'task', title: 'Call', body: 'Call Pat' } } as const;
  interact.mockResolvedValueOnce({ op: stage.op, proposalId: crypto.randomUUID() });
  expect(await service.interact({ ...info, command: stage })).toBeNull();
});
