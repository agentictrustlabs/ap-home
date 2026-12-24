import { afterEach,describe,expect,it,vi } from 'vitest';
import { credentialDigestOf as digest, credentialStatusHead, type Hex32, type CredentialStatusCommand } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusActs,type IssuerActOptions } from '../src/credential-status-acts.js';
import { createPublicationJournal,statusCommitmentCall } from '../src/issuer-publication-journal.js';
import { issuerStatusResources } from '../src/credential-status-store.js';
import { writeVaultRecord } from '../src/catalog-store.js';
import { sqliteAvailable,sqliteVault } from './support/sqlite-vault.js';

const hash=(n:string)=>('0x'+n.repeat(64)) as Hex32;
const owner='0x1111111111111111111111111111111111111111';
const issuer='eip155:41:'+owner;
const pin={issuer:owner,resolver:'0x2222222222222222222222222222222222222222',chainId:41,predicate:hash('1')} as const;
const time=1800000000000;
const opened:ReturnType<typeof sqliteVault>[]=[];
afterEach(()=>{for(const d of opened.splice(0))d.sqlite.close();});
async function setup() {
  const db=sqliteVault();
  opened.push(db);
  const {vault}=db;
  let block=1n, commitment=hash('0');
  const submit=(value:Hex32)=>{commitment=value;block++;};
  const authorizeStatus=vi.fn<IssuerActOptions['authorizeStatus']>(async()=>'authorized');
  const options:IssuerActOptions={
    profile:pin, vault, now:()=>time, observerId:'eip155:42:0x'+'b'.repeat(40),
    readFinal:async()=>({block,blockHash:hash('f'),observedAtMs:time,freshUntilMs:time+60000,commitment}),
    authorize:async()=>true,verifyObserver:async()=>null,
    facets:['issuer-key:vc-jose:pilot-connect-1','issuer-key:sd-jwt:pilot-connect-1'],
    authorizeInventory:async()=>true,authorizeReservation:async()=>true,authorizeStatus,
  };
  const journal=createPublicationJournal(options);
  const genesis=credentialStatusHead(issuer,1,[]);
  await journal.begin(hash('e'),0);
  submit(statusCommitmentCall(pin,genesis).commitment);
  await journal.finalize(hash('e'),genesis);
  const acts=createIssuerStatusActs(options);
  const operation=hash('2'),policyDigest=hash('3');
  const slots=await acts.reserve(operation,policyDigest);
  const credentialDigest=digest({slots});
  const record={type:'ap.issuance.v1',digest:credentialDigest,issuedAt:'2026-12-21T12:00:00Z',policyDigest};
  await vault.write({owner,resource:issuerStatusResources(credentialDigest).issued,data:record});
  const origin={issuer,credentialDigest,policyDigest,issuanceDigest:digest(record),issuedAt:time/1000,slots};
  const change=(action:CredentialStatusCommand['action'],revision:number):CredentialStatusCommand=>({
    issuer,credentialDigest,policyDigest,actor:issuer,action,at:time/1000+revision+1,expectedRevision:revision,
    operationId:digest({action,revision}),mandateDigest:hash('6'),evidenceDigest:hash('7'),reasonRef:hash('8'),
  });
  const init=()=>acts.initialize(operation,origin,1);
  async function finalize(r:Awaited<ReturnType<typeof init>>) {
    if(!('publication' in r) || r.publication!=='pending')throw Error('expected_pending');
    submit(r.call.commitment);
    await acts.finalize(r.operation,r.head);
  }
  return {acts,options,submit,journal,operation,origin,authorizeStatus,change,init,finalize};
}
describe.runIf(sqliteAvailable)('Connect status acts with the encrypted issuer vault',()=>{
  it('reserves independently on both facets, with a stable winner for concurrent retries',async()=>{
    const {acts,origin,operation,options}=await setup();
    expect(origin.slots.map(s=>s.list)).toEqual(options.facets);
    expect(await acts.reserve(operation,origin.policyDigest)).toEqual(origin.slots);
    const results=await Promise.all([1,2,3].map(()=>acts.reserve(hash('b'),origin.policyDigest)));
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    for(const [i,s] of results[0]!.entries())expect(s.index).not.toBe(origin.slots[i]!.index);
    await expect(acts.reserve(operation,hash('a'))).rejects.toThrow();
    await expect(createIssuerStatusActs({...options,authorizeReservation:async()=>false})
      .reserve(operation,origin.policyDigest)).rejects.toThrow();
  });
  it('requires exact reserved slots, the issued record and live authority before blocking publication',async()=>{
    const {acts,origin,journal,operation,authorizeStatus,init}=await setup();
    await expect(acts.initialize(operation,{...origin,slots:[...origin.slots].reverse()},1)).rejects.toThrow();
    expect(await acts.initialize(operation,{...origin,issuanceDigest:hash('b')},1)).toMatchObject({reason:'issuance_mismatch'});
    authorizeStatus.mockResolvedValueOnce('denied');
    expect(await init()).toEqual({outcome:'refused',reason:'authority_denied'});
    expect((await journal.readFinalizedHead(issuer))?.head.sequence).toBe(1);
  });
  it('resumes only the exact pending publication and keeps observer confirmation separate',async()=>{
    const {acts,init,operation,origin,options,journal,finalize}=await setup();
    const first=await init();
    expect(first).toMatchObject({outcome:'recorded',publication:'pending'});
    if(!('publication' in first) || first.publication!=='pending')throw Error();
    expect(await journal.readFinalizedHead(issuer)).toBeNull();
    await expect(acts.finalize(first.operation,first.head)).rejects.toThrow();
    const retry=await createIssuerStatusActs(options).initialize(operation,origin,1);
    expect(retry).toMatchObject({outcome:'duplicate',call:first.call,head:first.head});
    const revoked=createIssuerStatusActs({...options,authorize:async action=>action.action!=='begin'});
    await expect(revoked.initialize(operation,origin,1)).rejects.toThrow('journal_denied');
    await expect(createIssuerStatusActs({...options,authorizeReservation:async()=>false}).initialize(operation,origin,1)).rejects.toThrow();
    await expect(journal.finalize(first.operation,{...first.head,inventoryDigest:hash('b')})).rejects.toThrow('journal_conflict');
    await finalize(retry);
    await acts.finalize(first.operation,first.head);
    for(const data of [null,{}])expect(await writeVaultRecord(options.vault as ReturnType<typeof sqliteVault>['vault'],
      owner,'credential.issued:'+origin.credentialDigest,data)).toMatchObject({ok:false,error:'immutable_issuance'});
    expect(await acts.readConfirmedHead(issuer,hash('4'))).toBeNull();
    expect(await acts.initialize(operation,origin,2)).toMatchObject({outcome:'duplicate',publication:'unchanged'});
  });
  it('suspends, reinstates and permanently revokes the same credential on both facets',async()=>{
    const {acts,init,change,finalize,journal}=await setup();
    await finalize(await init());
    for(const [n,action] of (['suspend','reinstate','revoke'] as const).entries()){
      const result=await acts.change(change(action,n),n+2);
      expect(result).toMatchObject({outcome:'recorded',receipt:{after:['suspended','valid','revoked'][n]}});
      await finalize(result);
    }
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({sequence:5,count:1});
    await expect(acts.change(change('reinstate',3),5)).rejects.toThrow();
  });
});
