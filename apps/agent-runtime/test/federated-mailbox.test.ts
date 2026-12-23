// Offline contracts for the dedicated grant and the owner object's private storage adapter.
import { describe, expect, it, vi } from 'vitest';
import { buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import type { Address } from 'viem';
import { HOLDER_MAILBOX, type HolderMailbox, type HolderPrincipal } from '../src/federated-holder';
import { MailboxAccess, type MailboxPorts, type MailboxRequest } from '../src/federated-mailbox';
import { SessionPort, CustodyPort, MailboxPort } from '../src/federated-holder-ports';
import { liveBearer } from '../src/federated-holder-runtime';
import type { Env, IncomingDelegation } from '../src/index';

const addr = (n:string) => ('0x'+n.repeat(40)) as Address;
const scope = {subject:'eip155:321:'+addr('1'),origin:'https://estate.example.invalid',estate:'first',audience:addr('2')};
const env = { TIMESTAMP_ENFORCER:addr('3'), VALUE_ENFORCER:addr('4'), INTERACTIONS_SERVICE_SA:addr('5'), VAULT_SERVER_ID:'test-vault' };
const now = 1900000000000;
const actor = {kind:'eoa' as const,address:addr('6')};
const access = {actor,validUntil:now + 30000};
const grant = (resource = 'vault:'+HOLDER_MAILBOX) => ({
  delegator:addr('1'),delegate:addr('5'),authority:ROOT_AUTHORITY,salt:'9',signature:'0x03',
  caveats:[
    buildCaveat(env.TIMESTAMP_ENFORCER,encodeTimestampTerms(0,now/1000+4500)),
    buildCaveat(env.VALUE_ENFORCER,encodeValueTerms(0n)),
    buildVaultRecordScopeCaveat([{server:env.VAULT_SERVER_ID,resources:[resource],ops:['read','write']}]),
  ],
}) satisfies IncomingDelegation;

function setup() {
  const store = new MailboxAccess();
  const db = { wire:undefined as IncomingDelegation | undefined, time: now, mailbox:null as HolderMailbox|null };
  const ports = {
    load: async () => db.wire, store: async (w:IncomingDelegation) => { db.wire = w; },
    verify: vi.fn(async () => true), custody: vi.fn(async()=>true),
    read: vi.fn(async()=>db.mailbox),
    write: vi.fn(async(_wire:IncomingDelegation, next:HolderMailbox) => {db.mailbox=structuredClone(next);}),
  } satisfies MailboxPorts;
  const run = (input:MailboxRequest) => store.run(env,scope,input,ports,()=>db.time);
  const next:HolderMailbox = {type:'ap.federated-mailbox.v1',scope,email:'fixture@example.invalid',
    holder:crypto.randomUUID(),request:crypto.randomUUID(),mailboxVersion:crypto.randomUUID(),revision:1,validUntil:now+3600000};
  async function open() {
    await run({ action:'grant',...access,wire:grant() });
    const {owner} = await run({action:'session',...access}) as { owner:HolderPrincipal };
    return {owner,scope,key:HOLDER_MAILBOX} as const;
  }
  return {db,ports,run,next,open};
}

describe('holder mailbox', () => {
  it('requires a distinct current wire and rejects broad, wrong-subject, other-server and value grants',async()=>{
    const {run,ports,db}=setup();
    expect(await run({action:'ready',...access})).toEqual({ready:false});
    const paid = grant(), wrongServer = grant(), prolonged = grant();
    paid.caveats[1] = buildCaveat(env.VALUE_ENFORCER,encodeValueTerms(1n));
    wrongServer.caveats[2] = buildVaultRecordScopeCaveat([{server:'other',resources:['vault:'+HOLDER_MAILBOX],ops:['read','write']}]);
    prolonged.caveats[0] = buildCaveat(env.TIMESTAMP_ENFORCER,encodeTimestampTerms(0,now/1000+6000));
    for (const wire of [grant('vault:credential.federated:*'),grant('vault:credential.federated:home'),paid,wrongServer,prolonged,
      {...grant(),delegator:addr('7')}, {...grant(),delegate:addr('8')}]) {
      await expect(run({action:'grant',...access,wire})).rejects.toThrow();
    }
    expect(ports.verify).not.toHaveBeenCalled();
    ports.verify.mockResolvedValue(false);
    await expect(run({action:'grant',...access,wire:grant()})).rejects.toThrow();
    expect(db.wire).toBeUndefined();
  });

  it('checks current custody, the grant, private scope and exact revision for each operation', async()=>{
    const {run,open,next,ports,db}=setup(), req = await open();
    expect(await run({action:'custody',owner:req.owner})).toEqual({authorized:true});
    const write = {action:'write',...req,revision:0,next} as const;
    expect(await run(write)).toEqual({written:true});
    expect(await run(write)).toEqual({written:false});
    expect(ports.write).toHaveBeenCalledTimes(1);
    expect(await run({action:'read',...req})).toEqual({mailbox:next});
    expect(ports.read).toHaveBeenCalledWith(grant());
    await expect(run({action:'read',...req,scope:{...scope,audience:addr('7')}})).rejects.toThrow();
    await expect(run({action:'read',...req,owner:{...req.owner,credential:crypto.randomUUID()}})).rejects.toThrow();
    ports.custody.mockResolvedValueOnce(false);
    await expect(run({action:'read',...req})).rejects.toThrow();
    ports.verify.mockResolvedValueOnce(false);
    await expect(run({action:'read',...req})).rejects.toThrow();
    db.time=access.validUntil;
    await expect(run({action:'read',...req})).rejects.toThrow();
    expect(ports.read).toHaveBeenCalledTimes(3);
  });

  it('distinguishes failed reads from absence and rechecks revocation before committing',async()=>{
    const {run,open,next,ports}=setup(), req=await open();
    const write = {action:'write',...req,revision:0,next} as const;
    ports.read.mockRejectedValueOnce(Error('storage unavailable'));
    await expect(run(write)).rejects.toThrow();
    ports.verify.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(run(write)).rejects.toThrow();
    await expect(run({...write,next:{...next,revision:2}})).rejects.toThrow();
    expect(ports.write).not.toHaveBeenCalled();
  });
});

it('checks this bearer only at the pinned Home and refuses signout, redirect and stale session responses',async()=>{
  const fetch = vi.fn(async(_request: Request)=>new Response(null,{status:204,headers:{'x-ap-session-exp':String(Math.floor(Date.now()/1000)+60)}}));
  const site = {ESTATE_ID:scope.estate, CHAIN_ID:'321', ALLOWED_ORIGINS:scope.origin,
    FEDERATED_HOME_ORIGIN:scope.origin, FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience:scope.audience}),
    HOLDER_HOME_AUTH:{fetch}} as unknown as Env;
  expect(await liveBearer(site,'opaque',scope.subject)).toBeGreaterThan(Date.now());
  const request = fetch.mock.calls[0]![0];
  expect(request.url).toBe(scope.origin+'/me/holder-session');
  expect(request.redirect).toBe('manual');
  expect(request.headers.get('authorization')).toBe('Bearer opaque');
  for (const status of [401,302,403,204,503]) {
    fetch.mockResolvedValueOnce(new Response(null,{status,headers:{'x-ap-session-exp':'0'}}));
    await expect(liveBearer(site,'opaque',scope.subject)).rejects.toThrow();
  }
  await expect(liveBearer(site,'opaque','eip155:322:'+addr('1'))).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('binds the three private roles to one estate and forwards only the scoped principal',async()=>{
  const {open}=setup(), {owner:original}=await open();
  const owner = {...original,validUntil:Date.now()+20_000};
  const HOLDER_SITE = JSON.stringify({estate:scope.estate,origin:scope.origin,audience:scope.audience,chainId:321,emailIssuer:addr('8')});
  const verifySession = vi.fn(async()=>({...owner,unrelated:'omitted'}));
  const hasCustody = vi.fn(async()=>true);
  const read = vi.fn(async()=>null);
  const session = Object.assign(new SessionPort(), {env:{HOLDER_SITE,ESTATE:{verifySession}}});
  const custody = Object.assign(new CustodyPort(), {env:{HOLDER_SITE,ESTATE:{hasCustody}}});
  const mailbox = Object.assign(new MailboxPort(), {env:{HOLDER_SITE,ESTATE:{read}}});
  expect(await session.verifySession('opaque')).toEqual(owner);
  expect(await custody.hasCustody(owner)).toBe(true);
  expect(await mailbox.read(scope,HOLDER_MAILBOX,owner)).toBeNull();
  await expect(custody.hasCustody({...owner,validUntil:Date.now()-1})).rejects.toThrow();
  await expect(mailbox.read({...scope,subject:'eip155:321:'+addr('9')},HOLDER_MAILBOX,owner)).rejects.toThrow();
  await expect(mailbox.read({...scope,origin:'https://elsewhere.example.invalid'},HOLDER_MAILBOX,owner)).rejects.toThrow();
  expect(hasCustody).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
});
