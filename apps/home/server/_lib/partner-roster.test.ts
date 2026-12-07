import { beforeEach, expect, it, vi } from 'vitest';
import type { FnContext } from './server-broker';
import { verifiedStewardship } from './steward-record';
import { verifyOrgGrantToMember } from './verify-stewardship';
import { partnerPage, programMember, programSteward, recordPartner } from './partner-roster';

vi.mock('./steward-record', () => ({ verifiedStewardship: vi.fn() }));
vi.mock('./verify-stewardship', () => ({ verifyOrgGrantToMember: vi.fn() }));
const program = { governor: 'governor', workspace: 'workspace', purpose: 'partner' };
const data = new Map<string,string>();
const env = {AUTH_CODES:{
  get: async (key:string) => data.get(key) ?? null,
  put: async (key:string, value:string) => { data.set(key,value); },
  list: async ({prefix}:{prefix:string}) => ({keys:[...data.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true}),
}} as unknown as FnContext['env'];

beforeEach(()=>{ data.clear(); vi.resetAllMocks(); });
it('requires verified admission and distinguishes a member from a program steward',async()=>{
  data.set('related:alice:governor', JSON.stringify({relationship:'member',memberAccessDelegation:{}}));
  expect(await programMember(env,program,'alice')).toBe(false);
  vi.mocked(verifyOrgGrantToMember).mockResolvedValue(true);
  expect(await programMember(env,program,'alice')).toBe(true);
  expect(await programSteward(env,program,'alice')).toBe(false);
});
it('retains verified enrollments once on the governor roster and scopes the personal list to current custody',async()=>{
  expect(await recordPartner(env,program,'alice','org','North','north.org')).toBe(false);
  vi.mocked(verifiedStewardship).mockResolvedValue({} as never);
  data.set('related:alice:org',JSON.stringify({parent:'alice'}));
  await recordPartner(env,program,'alice','org','North','north.org');
  await recordPartner(env,program,'alice','org','North','north.org');
  expect((await partnerPage(env,program,'bob',false)).organizations).toHaveLength(0);
  expect((await partnerPage(env,program,'alice',false)).organizations).toHaveLength(1);
  vi.mocked(verifiedStewardship).mockResolvedValue(null);
  expect((await partnerPage(env,program,'alice',false)).organizations).toHaveLength(0);
  expect((await partnerPage(env,program,'admin',true)).organizations).toMatchObject([{name:'North',custodian:'alice'}]);
  expect((await partnerPage(env,{...program,governor:'another'},'admin',true)).organizations).toHaveLength(0);
});
