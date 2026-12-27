import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { createPublicationJournal, createStatusFinalityReader, statusCommitmentCall,
  type StatusProfile, type ProfileReader, type JournalOptions } from '../src/issuer-publication-journal.js';
import { createIssuerStatusReceiptStore } from '../src/issuer-status-receipt.js';
import { PUBLICATION_RECORD_PREFIX } from '../src/credential-status-store.js';
import { VAULT_RECORD_PREFIX } from '../src/vault.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const hash=(c:string)=>('0x'+c.repeat(64)) as Hex32;
const pin:StatusProfile={issuer:'0x1111111111111111111111111111111111111111',
  resolver:'0x2222222222222222222222222222222222222222',chainId:41,predicate:hash('a')};
const issuer='eip155:41:'+pin.issuer;
const observerId='eip155:42:0x'+'bb'.repeat(20);
const head={type:'CredentialStatusHeadV1' as const,issuer,sequence:1,count:1,inventoryDigest:hash('b')};
const time=1800000000000;
function fixture() {
  let tip=hash('0'), final=tip, height=1n;
  const now=vi.fn(()=>time);
  const block=()=>({number:height,hash:hash(String(height)),timestamp:BigInt(Math.floor(now()/1000))});
  const client:ProfileReader={getChainId:async()=>41, getBlock:async b=>'blockTag' in b && b.blockTag==='latest' ?
    {...block(),number:height+1n,hash:hash('f')} : block(),
    readContract:async c=>c.blockNumber===height?final:tip};
  const readFinal=createStatusFinalityReader(pin,client,now);
  return {client,now,readFinal,stage(value:Hex32){tip=value;},mine(){final=tip;height++;}};
}
it('checks the configured resolver at finalized and latest blocks and refuses reorgs or stale chain time', async()=>{
  const {client,now,readFinal,stage,mine}=fixture();
  expect((await readFinal()).commitment).toBe(hash('0'));
  stage(statusCommitmentCall(pin,head).commitment);
  await expect(readFinal()).rejects.toThrow('publication_not_final');
  mine();
  const read=vi.spyOn(client,'readContract');
  expect((await readFinal()).block).toBe(2n);
  expect(read.mock.calls.map(([c])=>[c.address,c.args,c.blockNumber])).toEqual(
    [2n,3n].map(n=>[pin.resolver,[pin.issuer,pin.predicate],n]));
  const get=client.getBlock.bind(client);
  client.getBlock=async b=>({...await get(b),...('blockNumber' in b?{hash:hash('d')}:{})});
  await expect(readFinal()).rejects.toThrow('publication_not_final');
  client.getBlock=get;
  now.mockReturnValueOnce(time).mockReturnValueOnce(time).mockReturnValueOnce(time+300000);
  client.getBlock=async b=>({...await get(b),timestamp:BigInt(time/1000-300)});
  await expect(readFinal()).rejects.toThrow('publication_not_final');
  client.getChainId=async()=>42;
  await expect(readFinal()).rejects.toThrow('wrong_status_chain');
  for (const invalid of [{issuer:observerId},{count:0},{count:131073},{sequence:0},{inventoryDigest:hash('0')}])
    expect(()=>statusCommitmentCall(pin,{...head,...invalid})).toThrow('invalid_status_head');
});

const opened:ReturnType<typeof sqliteVault>[]=[];
afterEach(()=>{for (const d of opened.splice(0)) d.sqlite.close();});
function db() {
  const d=sqliteVault();
  opened.push(d);
  const f=fixture();
  const authorize=vi.fn<JournalOptions['authorize']>(async()=>true);
  const verifyObserver=vi.fn<JournalOptions['verifyObserver']>(async b=>({...b,observerRef:'sha256:'+'a'.repeat(64),
    authenticated:true,independent:true,finalized:true,pending:false,observedAtMs:time,freshUntilMs:time+60000}));
  const options={vault:d.vault,profile:pin,observerId,readFinal:f.readFinal,now:f.now,authorize,verifyObserver};
  return {...d,...f,authorize,options,restart:()=>createPublicationJournal(options)};
}
describe.skipIf(!sqliteAvailable)('private publication journal',()=>{
  it('enrolls only the finalized Core empty head and rejects a later reset',async()=>{
    const {restart,stage,mine}=db();
    // credentialStatusHead(issuer,1,[]) from released Core
    const empty={...head,count:0,inventoryDigest:'0x4144f235b609edbd544d468099a8ef4b9752f5cc3e7141e0c4074fea8febc3d2' as Hex32};
    const j=restart();
    await j.begin(hash('1'),0);
    stage(statusCommitmentCall(pin,empty).commitment);
    expect(await j.readFinalizedHead(issuer)).toBeNull();
    mine();
    await j.finalize(hash('1'),empty);
    expect((await restart().readFinalizedHead(issuer))?.head).toEqual(empty);
    expect(()=>statusCommitmentCall(pin,{...empty,count:1})).toThrow('invalid_status_head');
    const second={...empty,sequence:2,inventoryDigest:credentialDigestOf({type:'CredentialStatusInventoryV1',issuer,sequence:2,entries:[]})};
    expect(()=>statusCommitmentCall(pin,second)).toThrow('invalid_status_head');
  });
  it('resumes the same pending act, refuses a competing act and requires the exact newer commitment',async()=>{
    const {restart,authorize,stage,mine,options}=db();
    const j=restart();
    expect(()=>createPublicationJournal({...options,observerId:issuer})).toThrow('invalid_observer');
    expect(await j.readFinalizedHead(issuer)).toBeNull();
    authorize.mockImplementationOnce(async()=>false);
    await expect(j.begin(hash('1'),0)).rejects.toThrow('journal_denied');
    expect(await j.begin(hash('1'),0)).toBe('started');
    expect(await restart().begin(hash('1'),0)).toBe('pending');
    expect(authorize.mock.lastCall?.[0].action).toBe('enroll');
    await expect(restart().begin(hash('2'),0)).rejects.toThrow('journal_busy');
    await expect(j.finalize(hash('2'),head)).rejects.toThrow('journal_conflict');
    stage(statusCommitmentCall(pin,head).commitment);
    await expect(j.finalize(hash('1'),head)).rejects.toThrow('publication_not_final');
    mine();
    await expect(j.finalize(hash('1'),{...head,count:2})).rejects.toThrow('journal_conflict');
    expect(await restart().readFinalizedHead(issuer)).toBeNull();
    await restart().finalize(hash('1'),head);
    expect((await restart().readFinalizedHead(issuer))?.head).toEqual(head);
    expect(await j.readFinalizedHead(observerId)).toBeNull();
    await expect(j.begin(hash('2'),0)).rejects.toThrow('journal_conflict');
    await expect(j.begin(hash('1'),1)).rejects.toThrow('journal_duplicate');
    stage(hash('0'));mine();
    expect(await j.readFinalizedHead(issuer)).toBeNull();
    await expect(j.begin(hash('2'),1)).rejects.toThrow('journal_conflict');
  });
  it('serializes writers, retains a matching independent encrypted receipt and refuses expired confirmation',async()=>{
    const {restart,stage,mine,vault,now,options}=db();
    const results=await Promise.allSettled([restart().begin(hash('1'),0),restart().begin(hash('2'),0)]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const j=restart();
    stage(statusCommitmentCall(pin,head).commitment);mine();
    await j.finalize(results[0]?.status==='fulfilled'?hash('1'):hash('2'),head);
    expect(await j.readConfirmedHead(issuer,hash('f'))).toBeNull();
    const h=(c:string)=>'sha256:'+c.repeat(64);
    const receipt={type:'IssuerStatusReadbackV1',issuer,sequence:1,revisionDigest:h('1'),
      listDigests:{revocation:h('2'),suspension:h('3'),token:h('4')},
      issuedAt:time/1000,expiresAt:time/1000+3600,observedAtMs:time};
    const digest=credentialDigestOf(receipt);
    await expect(j.confirm(digest)).rejects.toThrow('receipt_unconfirmed');
    const store=createIssuerStatusReceiptStore({vault,owner:pin.issuer,chainId:41,observerId,now,
      authorize:async()=>true,verifyObserver:async b=>({...b,observerRef:h('a'),authenticated:true,independent:true,
        finalized:true,pending:false,observedAtMs:time,freshUntilMs:time+60000})});
    expect(await store.retain(receipt)).toBe('recorded');
    await j.confirm(digest);
    expect((await restart().readConfirmedHead(issuer,digest))?.head).toEqual(head);
    expect(await j.readConfirmedHead(issuer,hash('a'))).toBeNull();
    options.verifyObserver.mockResolvedValueOnce(null);
    expect(await j.readConfirmedHead(issuer,digest)).toBeNull();
    now.mockReturnValue(time+60000);
    expect(await j.readConfirmedHead(issuer,digest)).toBeNull();
    await expect(j.confirm(digest)).rejects.toThrow('receipt_stale');
    await j.begin(hash('3'),1);
    expect(await restart().readFinalizedHead(issuer)).toBeNull();
  });
  it('says one fixed word when a head read or a confirmation stops (spec 466 L1)',async()=>{
    const {stage,mine,vault,now,options}=db();
    const said:string[]=[];
    const j=createPublicationJournal({...options,said:w=>said.push(w)});
    const words=()=>said.splice(0);
    expect(await j.readFinalizedHead(issuer)).toBeNull();
    expect(words()).toEqual(['journal_pending']);
    await j.begin(hash('1'),0);
    stage(statusCommitmentCall(pin,head).commitment);mine();
    await j.finalize(hash('1'),head);
    expect(await j.readFinalizedHead(issuer)).not.toBeNull();
    expect(await j.readConfirmedHead(issuer,hash('f'))).toBeNull();
    expect(words()).toEqual(['journal_not_confirmed']);
    const h=(c:string)=>'sha256:'+c.repeat(64);
    const receipt={type:'IssuerStatusReadbackV1',issuer,sequence:1,revisionDigest:h('1'),
      listDigests:{revocation:h('2'),suspension:h('3'),token:h('4')},
      issuedAt:time/1000,expiresAt:time/1000+3600,observedAtMs:time};
    const digest=credentialDigestOf(receipt);
    await expect(j.confirm(digest)).rejects.toThrow('receipt_unconfirmed');
    expect(words()).toEqual(['receipt_unconfirmed']);
    await createIssuerStatusReceiptStore({vault,owner:pin.issuer,chainId:41,observerId,now,
      authorize:async()=>true,verifyObserver:options.verifyObserver}).retain({...receipt});
    // A refused finality reading is the reader's own word: the journal adds none.
    await expect(createPublicationJournal({...options,said:w=>said.push(w),readFinal:async()=>{throw Error('publication_not_final');}})
      .confirm(digest)).rejects.toThrow('publication_not_final');
    expect(words()).toEqual([]);
    await j.confirm(digest);
    expect(words()).toEqual([]);
    now.mockReturnValue(time+60000);
    await expect(j.confirm(digest)).rejects.toThrow('receipt_stale');
    expect(await j.readConfirmedHead(issuer,digest)).toBeNull();
    expect(words()).toEqual(['receipt_stale','receipt_stale']);
  });
  it('makes a head read again when the journal is written during it, three times at most (spec 466)',async()=>{
    const {stage,mine,vault,now,options}=db();
    const resource=VAULT_RECORD_PREFIX+PUBLICATION_RECORD_PREFIX+'journal:41';
    const setup=createPublicationJournal(options);
    await setup.begin(hash('1'),0);
    stage(statusCommitmentCall(pin,head).commitment);mine();
    await setup.finalize(hash('1'),head);
    const h=(c:string)=>'sha256:'+c.repeat(64);
    const receipt=(n:string)=>({type:'IssuerStatusReadbackV1',issuer,sequence:1,revisionDigest:h(n),
      listDigests:{revocation:h('2'),suspension:h('3'),token:h('4')},issuedAt:time/1000,expiresAt:time/1000+3600,observedAtMs:time});
    const store=createIssuerStatusReceiptStore({vault,owner:pin.issuer,chainId:41,observerId,now,authorize:async()=>true,verifyObserver:options.verifyObserver});
    const [first,second]=[receipt('1'),receipt('5')].map(r=>credentialDigestOf(r));
    await store.retain(receipt('1'));await store.retain(receipt('5'));
    await setup.confirm(first);
    // A clock's write lands during a finality reading: the journal's row moves under the read.
    let moves=0, readings=0;
    const said:string[]=[];
    const reader=(move:(row:{data:unknown;rev:number})=>unknown)=>createPublicationJournal({...options,said:w=>said.push(w),readFinal:async()=>{
      readings++;
      if (moves-->0) { const row=(await vault.readStored(pin.issuer,resource))!; await vault.writeGuarded(pin.issuer,resource,move(row) as never,{expectRev:row.rev}); }
      return options.readFinal();
    }});
    // The same confirmation written again (the row's revision moves, nothing else): the second read answers.
    const same=reader(row=>row.data);
    moves=1;
    expect((await same.readFinalizedHead(issuer))?.head).toEqual(head);
    expect({readings,said}).toEqual({readings:2,said:[]});
    moves=1; readings=0;
    expect(await same.readConfirmedHead(issuer,first)).toMatchObject({head});
    expect(readings).toBe(2);
    // A new reading confirmed during the read: the latest confirmed head is read again under the new confirmation.
    const confirming=reader(row=>({...(row.data as object),confirmation:second}));
    moves=1; readings=0;
    expect(await confirming.readLatestConfirmedHead(issuer)).toMatchObject({head,receiptDigest:second});
    expect(readings).toBe(2);
    // A journal that keeps moving is refused after three reads, with its word.
    moves=9; readings=0; said.length=0;
    expect(await same.readFinalizedHead(issuer)).toBeNull();
    expect({readings,said}).toEqual({readings:3,said:['journal_moved']});
    // An act that began during the read: the second read finds the journal pending, and answers nothing.
    const beginning=reader(row=>({...(row.data as object),pending:true,confirmation:null,operation:hash('7')}));
    moves=1; readings=0; said.length=0;
    expect(await beginning.readLatestConfirmedHead(issuer)).toBeNull();
    expect({readings,said}).toEqual({readings:1,said:['journal_pending']});
  });
});
