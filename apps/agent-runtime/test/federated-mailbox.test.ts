// Offline contracts for the dedicated grant and the owner object's private storage adapter.
import { describe, expect, it, vi } from 'vitest';
import { buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import type { Address } from 'viem';
import { HOLDER_MAILBOX, type HolderMailbox, type MailboxView, type HolderPrincipal, type HolderAuthorization, type HolderIntent, type HolderProofRequest } from '../src/federated-holder';
import { MailboxAccess, type MailboxPorts, type MailboxRequest } from '../src/federated-mailbox';
import { createEmailHolderWorker } from '../src/federated-holder-worker';
import { federatedHome } from '../src/federated-home-bindings';
import { privateLimits } from '../src/holder-email-policy';
import { SessionPort, CustodyPort, MailboxPort, PolicyPort } from '../src/federated-holder-ports';
import { fixture as signingFixture } from './email-holder-fixture.js';
import HolderSigner from '../src/holder-signing-port.js';
import HolderEvidence from '../src/holder-evidence-port.js';
import { HolderSession, HolderCustody, HolderPolicy, HolderMailboxVault, HolderRelease, HolderSigning, HolderApprovalReader, liveBearer } from '../src/federated-holder-runtime';
import type { Env, IncomingDelegation } from '../src/index';

const addr = (n:string) => ('0x'+n.repeat(40)) as Address;
const scope = {subject:'eip155:321:'+addr('1'),origin:'https://estate.example.invalid',estate:'first',audience:addr('2')};
const issuer=addr('9');
const env = {
  HOLDER_LIMIT_KEY:btoa('fixture-'.repeat(4)).replace(/=/g,''),
  FEDERATED_CREDENTIALS_PROFILE: JSON.stringify({audience:scope.audience,profiles:{EmailVerified:{account:'eip155:123:'+issuer}}}),
  TIMESTAMP_ENFORCER:addr('3'), VALUE_ENFORCER:addr('4'), INTERACTIONS_SERVICE_SA:addr('5'), VAULT_SERVER_ID:'test-vault' };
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
    delegationDigest: (wire:IncomingDelegation)=>digest(wire),
    read: vi.fn(async()=>db.mailbox),
    write: vi.fn(async(_wire:IncomingDelegation, next:HolderMailbox) => {db.mailbox=structuredClone(next);}),
  } satisfies MailboxPorts;
  const run = (input:MailboxRequest) => store.run(env,scope,input,ports,()=>db.time);
  const next:HolderMailbox = {type:'ap.federated-mailbox.v1',scope,email:'fixture@example.invalid',
    holder:crypto.randomUUID(),request:crypto.randomUUID(),mailboxVersion:crypto.randomUUID(),revision:1,validUntil:now+3600000};
  async function begin(intent:HolderIntent) {
    const out = await run({action:'consent',...access,intent}) as {reference:string};
    const reference = out.reference.split('.')[2]!;
    const {owner} = await run({action:'redeem',reference}) as {owner:HolderPrincipal};
    return {owner,reference};
  }
  async function open() {
    await run({ action:'grant',...access,wire:grant() });
    const intent:HolderIntent = {scope,operation:'open',email:next.email};
    const {owner}=await begin(intent);
    await run({action:'authorize',owner,intent});
    return {owner,scope,key:HOLDER_MAILBOX} as const;
  }
  async function proof(operation:'send'|'confirm'='send') {
    const {request,holder,mailboxVersion,validUntil} = next;
    const connection = {request,holder,mailboxVersion};
    const action = {issuer,purpose:'email.connect' as const,operation,
      ...(operation==='confirm'?{challenge:crypto.randomUUID()}:{})};
    const intent:HolderIntent = {scope,operation:'proof',connection,action};
    const {owner}=await begin(intent);
    const nonce = crypto.randomUUID();
    const {authorization}=await run({action:'authorize',owner,intent,nonce}) as {authorization:HolderAuthorization};
    return {binding:{...scope,...connection,validUntil},action,authorization,nonce,
      expiresAt:authorization.validUntil} satisfies HolderProofRequest;
  }
  return {db,ports,run,next,open,begin,proof};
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
    const {email,...metadata}=next;
    const view=await run({action:'read',...req});
    expect(view).toEqual({mailbox:{...metadata,matchesAddress:true}});
    expect(JSON.stringify(view)).not.toContain(email);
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
  expect(request.headers.get('host')).toBe(new URL(scope.origin).host);
  expect(request.headers.get('x-forwarded-host')).toBe(new URL(scope.origin).host);
  expect(request.headers.get('x-forwarded-proto')).toBe('https');
  expect(request.headers.has('cookie')).toBe(false);
  expect(request.redirect).toBe('manual');
  expect(request.headers.get('authorization')).toBe('Bearer opaque');
  for (const status of [401,302,403,204,503]) {
    fetch.mockResolvedValueOnce(new Response(null,{status,headers:{'x-ap-session-exp':'0'}}));
    await expect(liveBearer(site,'opaque',scope.subject)).rejects.toThrow();
  }
  await expect(liveBearer(site,'opaque','eip155:322:'+addr('1'))).rejects.toThrow();
  for (const pin of ['http://estate.example.invalid','https://elsewhere.example.invalid',scope.origin+'/other']) {
    await expect(liveBearer({...site,FEDERATED_HOME_ORIGIN:pin},'opaque',scope.subject)).rejects.toThrow();
  }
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

describe('exact approval and private issuer release',()=>{
  it('checks the one-use Home command before policy, including the approved destination',async()=>{
    const {run,begin,open,next}=setup();
    const req=await open();
    await expect(run({action:'write',...req,revision:0,next:{...next,email:'other@example.invalid'}})).rejects.toThrow();
    const intent:HolderIntent={scope,operation:'open',email:next.email};
    const {reference,owner}=await begin(intent);
    await expect(run({action:'redeem',reference})).rejects.toThrow();
    await expect(run({action:'read',...req,owner})).rejects.toThrow();
    await expect(run({action:'authorize',owner,intent:{...intent,email:'other@example.invalid'}})).rejects.toThrow();
    await run({action:'authorize',owner,intent});
    await expect(run({action:'authorize',owner,intent})).rejects.toThrow();
    const direct=await run({action:'session',...access}) as {owner:HolderPrincipal};
    await expect(run({action:'authorize',owner:direct.owner,intent})).rejects.toThrow();
  });

  it('consumes exactly one signing check and releases once to the sender for a matching send',async()=>{
    const {run,open,next,proof}=setup(), req=await open();
    await run({action:'write',...req,revision:0,next});
    const approved=await proof(), proofDigest=digest(approved);
    await expect(run({action:'inspect',proof:approved})).rejects.toThrow();
    for (const miss of [
      {...approved,proof:'unexpected'}, {...approved,nonce:crypto.randomUUID()}, {...approved,expiresAt:approved.expiresAt-1},
      {...approved,binding:{...approved.binding,request:crypto.randomUUID()}},
      {...approved,authorization:{...approved.authorization,delegationDigest:digest({other:true})}},
      {...approved,authorization:{...approved.authorization,consentDigest:digest({other:true})}},
      {...approved,action:{...approved.action,operation:'confirm' as const}},
    ]) await expect(run({action:'sign',proof:miss})).rejects.toThrow();
    const decision={proofDigest,validUntil:approved.expiresAt};
    expect(await run({action:'sign',proof:approved})).toEqual(decision);
    await expect(run({action:'sign',proof:approved})).rejects.toThrow();
    const status=await run({action:'inspect',proof:approved});
    expect(status).toEqual({...decision,limits:{destination:expect.any(String),holder:expect.any(String),source:expect.any(String)}});
    expect(JSON.stringify(status)).not.toContain(next.email);
    expect(await run({action:'deliver',proof:approved})).toEqual({proofDigest,address:next.email,
      request:next.request,mailboxVersion:next.mailboxVersion});
    await expect(run({action:'deliver',proof:approved})).rejects.toThrow();
    expect(await run({action:'inspect',proof:approved})).toEqual(status);
    const confirm=await proof('confirm');
    await run({action:'sign',proof:confirm});
    await expect(run({action:'deliver',proof:confirm})).rejects.toThrow();
  });

  it('blocks a superseded record, grant change, revocation, custody loss and expiry',async()=>{
    const {run,db,ports,open,next,proof}=setup(), req=await open();
    await run({action:'write',...req,revision:0,next});
    const approved=await proof();
    db.mailbox={...next,revision:2};
    await expect(run({action:'sign',proof:approved})).rejects.toThrow();
    db.mailbox=next;
    await run({action:'sign',proof:approved});
    ports.custody.mockResolvedValueOnce(false);
    await expect(run({action:'inspect',proof:approved})).rejects.toThrow();
    ports.verify.mockResolvedValueOnce(false);
    await expect(run({action:'deliver',proof:approved})).rejects.toThrow();
    db.wire={...grant(),salt:'8'};
    await expect(run({action:'inspect',proof:approved})).rejects.toThrow();
    db.wire=grant();
    db.time=approved.expiresAt;
    await expect(run({action:'deliver',proof:approved})).rejects.toThrow();
  });
});

it('keeps keyed limits stable across request rotation and scoped by address, holder and estate',async()=>{
  const {next}=setup();
  const key=env.HOLDER_LIMIT_KEY, a=await privateLimits(key,next);
  const b=await privateLimits(key,{...next,request:crypto.randomUUID(),email:next.email.toUpperCase(),holder:crypto.randomUUID()});
  expect(a).toEqual(b);
  expect(new Set(Object.values(a)).size).toBe(3);
  for (const value of Object.values(a)) expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const c=await privateLimits(key,{...next,email:'other@example.invalid'});
  expect(c).toEqual({...a,destination:expect.not.stringMatching(a.destination)});
  const d=await privateLimits(key,{...next,scope:{...scope,subject:'eip155:321:'+addr('3')}});
  expect(d).toEqual({...a,holder:expect.not.stringMatching(a.holder)});
  const e=await privateLimits(key,{...next,scope:{...scope,estate:'other'}});
  expect(e).toEqual({...a,source:expect.not.stringMatching(a.source)});
  await expect(privateLimits(undefined,next)).rejects.toThrow();
});

it('runs Home through the holder Worker and owner checks, with only the private signing and delivery endpoints stubbed',async()=>{
  const {run,next}=setup();
  await run({action:'grant',...access,wire:grant()});
  const {estate,origin,audience}=scope;
  const holder = createEmailHolderWorker({
    HOLDER_SITE:JSON.stringify({estate,origin,audience,chainId:321,emailIssuer:issuer}),
    HOLDER_SESSION:{async verifySession(token) {
      expect(token).toMatch(/^home\./);
      const result=await run({action:'redeem',reference:token.split('.')[2]!});
      return (result as {owner:HolderPrincipal}).owner;
    }},
    HOLDER_CUSTODY:{async hasCustody(owner){return 'authorized' in await run({action:'custody',owner});}},
    HOLDER_POLICY:{async authorize(owner,intent,nonce){
      const result=await run({action:'authorize',owner,intent,nonce});
      return (result as {authorization:HolderAuthorization}).authorization;
    }},
    HOLDER_MAILBOX:{
      async read(scope,key,owner){return (await run({action:'read',scope,key,owner}) as {mailbox:MailboxView|null}).mailbox;},
      async compareAndSet(scope,key,revision,next,owner){
        return (await run({action:'write',scope,key,owner,revision,next}) as {written:boolean}).written;
      },
    },
    HOLDER_SIGNER:{async sign(proof){
      expect(await run({action:'sign',proof})).toEqual({proofDigest:digest(proof),validUntil:proof.expiresAt});
      return 'offline-proof';
    }},
    HOLDER_EVIDENCE:{async verify(proof){return proof==='offline-proof';}},
  },()=>now);
  const send=vi.fn(async(request:Request)=>{
    if (request.url==='https://issuers.internal/prepare-email') return new Response(null,{status:204});
    expect(await request.json()).toEqual({proof:'offline-proof'});
    return Response.json({state:'accepted',challenge:crypto.randomUUID()});
  });
  const unused=async()=>{throw Error('unexpected service');};
  const records:unknown[]=[];
  const home=federatedHome({
    FEDERATED_CREDENTIALS_PROFILE:env.FEDERATED_CREDENTIALS_PROFILE,
    FEDERATED_HOLDER:holder,FEDERATED_ISSUERS:{fetch:send},FEDERATED_TRUST:{fetch:unused},FEDERATED_RECEIPTS:{fetch:unused},
  },scope,'opaque-home-session',{
    read:async()=>null,write:async(_key,value)=>{records.push(value);},
  },()=>now,async intent=>(await run({action:'consent',...access,intent}) as {reference:string}).reference);
  expect((await home.act({action:'send',email:next.email})).connection).toBe('code');
  expect(send).toHaveBeenCalledTimes(2);
  const hint=send.mock.calls[0]![0];
  expect(hint.url).toBe('https://issuers.internal/prepare-email');
  expect(hint.body).toBeNull();
  expect([...hint.headers]).toEqual([['x-ap-audience',scope.audience]]);
  expect(send.mock.calls[1]![0].url).toBe('https://issuers.internal/send');
  expect(JSON.stringify(records)).not.toContain(next.email);
});

it('keeps the runtime credential route closed without an approved estate profile',async()=>{
  const app=(await import('../src/index.js')).default;
  const target='https://runtime.example.invalid';
  const site={CHAIN_ID:'321',ALLOWED_ORIGINS:scope.origin,CSRF_SECRET:'ab'.repeat(32)} as Env;
  const prior=process.env.CSRF_SECRET;
  try {
    const csrf=await app.fetch(new Request(target+'/auth/csrf',{headers:{origin:scope.origin}}),site);
    const {token}=await csrf.json() as {token:string};
    const cookie=csrf.headers.get('set-cookie')!.split(';')[0]!;
    const result=await app.fetch(new Request(target+'/session/federated-credentials',{
      method:'POST',headers:{origin:scope.origin,cookie,'x-csrf-token':token,'content-type':'application/json'},
      body:JSON.stringify({action:'status'}),
    }),site);
    expect(result.status).toBe(404);
    expect(await result.json()).toEqual({error:'not_configured'});
  } finally {
    if (prior===undefined) delete process.env.CSRF_SECRET;
    else process.env.CSRF_SECRET=prior;
  }
});

it('binds the private RPCs to one live send, independent verification and one delivery',async()=>{
  const time=vi.spyOn(Date,'now').mockReturnValue(now);
  try {
    const {run,next}=setup(), f=await signingFixture();
    await run({action:'grant',...access,wire:grant()});
    const {estate,origin,audience}=scope;
    Object.assign(f.site,{estate,origin,audience,chainId:321,emailIssuer:issuer});
    f.pins.issuer='eip155:123:'+issuer;
    const HOLDER_SITE=JSON.stringify(f.site), HOLDER_KEY=JSON.stringify(f.pins);
    const runtime = {
      ...env,ESTATE_ID:estate,CHAIN_ID:'321',ALLOWED_ORIGINS:origin,FEDERATED_HOME_ORIGIN:origin,
      A2A_INTERNAL_MARKER:'1'.repeat(64),
      INTERACTIONS:{idFromName:(id:string)=>id,get:(id:string)=>({
        async fetch(request:Request) {
          expect(id).toBe(addr('1'));
          expect(request.url).toBe('https://do/interactions/'+id+'/internal.holder.mailbox');
          return Response.json({ok:true,...await run(await request.json() as MailboxRequest)});
        },
      })},
    };
    const bind=<T extends object>(rpc:T)=>Object.assign(rpc,{env:runtime});
    const approval=bind(new HolderSigning()), release=bind(new HolderRelease());
    const reader=bind(new HolderApprovalReader());
    expect('deliver' in reader).toBe(false);
    const signer=Object.assign(new HolderSigner(),{env:{...f.env,HOLDER_SITE,HOLDER_KEY,
      HOLDER_APPROVAL:{async authorizeSigning(request: HolderProofRequest) {
        expect(await reader.inspect(request)).toBeNull();
        const decision=await approval.authorizeSigning(request);
        expect(await reader.inspect(request)).toEqual({proofDigest:digest(request),validUntil:request.expiresAt});
        expect(await reader.inspect({...request,nonce:crypto.randomUUID()})).toBeNull();
        f.state.approved=!!decision;
        return decision;
      }},
    }});
    const evidence=Object.assign(new HolderEvidence(),{env:{HOLDER_SITE,HOLDER_KEY}});
    const holder = createEmailHolderWorker({
      HOLDER_SITE,HOLDER_SIGNER:signer,HOLDER_EVIDENCE:evidence,
      HOLDER_SESSION:Object.assign(new SessionPort(),{env:{HOLDER_SITE,ESTATE:bind(new HolderSession())}}),
      HOLDER_CUSTODY:Object.assign(new CustodyPort(),{env:{HOLDER_SITE,ESTATE:bind(new HolderCustody())}}),
      HOLDER_MAILBOX:Object.assign(new MailboxPort(),{env:{HOLDER_SITE,ESTATE:bind(new HolderMailboxVault())}}),
      HOLDER_POLICY:Object.assign(new PolicyPort(),{env:{HOLDER_SITE,ESTATE:bind(new HolderPolicy())}}),
    });
    const unused=async()=>{throw Error('unexpected service');};
    const home=federatedHome({
      FEDERATED_CREDENTIALS_PROFILE:env.FEDERATED_CREDENTIALS_PROFILE,
      FEDERATED_HOLDER:holder,FEDERATED_TRUST:{fetch:unused},FEDERATED_RECEIPTS:{fetch:unused},
      FEDERATED_ISSUERS:{async fetch(request){
        if (request.url==='https://issuers.internal/prepare-email') throw Error('no hints');
        const {proof}=await request.json() as {proof:string};
        const payload=JSON.parse(Buffer.from(proof.split('.')[1]!,'base64url').toString('utf8'));
        const signed:HolderProofRequest=payload.request;
        expect(await evidence.verify(proof,signed)).toBe(true);
        expect(await approval.authorizeSigning(signed)).toBeNull();
        expect((await release.inspect(signed))?.proofDigest).toBe(digest(signed));
        expect((await release.deliver(signed)).address).toBe(next.email);
        await expect(release.deliver(signed)).rejects.toThrow();
        return Response.json({state:'accepted',challenge:crypto.randomUUID()});
      }},
    },scope,'opaque-home-session',{read:async()=>null,write:async()=>{}},()=>now,
    async intent=>(await run({action:'consent',...access,intent}) as {reference:string}).reference);
    expect((await home.act({action:'send',email:next.email})).connection).toBe('code');
    expect(f.state.count).toBe(1);
  } finally {time.mockRestore();}
});

it('joins both live checks before reading, including late custody expiry',async()=>{
  const {run,ports,db,open}=setup();
  const read={action:'read' as const,...await open()};
  ports.verify.mockClear();
  ports.custody.mockImplementationOnce(async()=>{
    await Promise.resolve();
    expect(ports.verify).toHaveBeenCalledTimes(1);
    db.time=access.validUntil;
    return true;
  });
  await expect(run(read)).rejects.toThrow('private_mailbox_refused');
  expect(ports.read).not.toHaveBeenCalled();
});
