import { afterEach,describe,expect,it,vi } from 'vitest';
import { credentialDigestOf as digest, credentialStatusHead, type Hex32, type CredentialStatusCommand } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusActs,INVENTORY_PREFIX,type IssuerActOptions } from '../src/credential-status-acts.js';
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
  /** One scheduled act: publish head `sequence + 1`, mine its commitment, finalize it. */
  async function publish(sequence:number,by=acts) {
    const r=await by.publish(sequence);
    if(!r)throw Error('expected_publication');
    submit(r.call.commitment);
    await by.finalize(r.operation,r.head);
    return r;
  }
  return {acts,options,vault,submit,journal,operation,origin,authorizeStatus,change,publish,chainCommitment:()=>commitment};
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
  it('requires exact reserved slots, the issued record and live authority before keeping an origin, and moves no head',async()=>{
    const {acts,origin,journal,operation,authorizeStatus,chainCommitment}=await setup();
    const before=chainCommitment();
    await expect(acts.enqueue(operation,{...origin,slots:[...origin.slots].reverse()})).rejects.toThrow();
    await expect(acts.enqueue(operation,{...origin,issuanceDigest:hash('b')})).rejects.toThrow();
    authorizeStatus.mockResolvedValueOnce('denied');
    await expect(acts.enqueue(operation,origin)).rejects.toThrow();
    authorizeStatus.mockResolvedValueOnce('indeterminate');
    await expect(acts.enqueue(operation,origin)).rejects.toThrow();
    expect(await acts.enqueue(operation,origin)).toBe('queued');
    expect(await acts.enqueue(operation,origin)).toBe('queued');
    // The issuance is a private write: the head, its sequence and the chain are as they were.
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({sequence:1,count:0});
    expect(chainCommitment()).toBe(before);
  });
  it('publishes the whole intake as one head, resumes only the exact pending act and keeps observer confirmation separate',async()=>{
    const {acts,operation,origin,options,journal,submit}=await setup();
    await acts.enqueue(operation,origin);
    const first=await acts.publish(1);
    if(!first)throw Error();
    expect(first).toMatchObject({items:1,refused:[],head:{sequence:2,count:1}});
    expect(await journal.readFinalizedHead(issuer)).toBeNull();
    await expect(acts.finalize(first.operation,first.head)).rejects.toThrow();
    // While the act is pending nothing is offered, reserved or covered.
    await expect(acts.reserve(hash('c'),origin.policyDigest)).rejects.toThrow();
    await expect(acts.covers(origin.credentialDigest,origin.slots)).rejects.toThrow();
    const retry=await createIssuerStatusActs(options).publish(1);
    expect(retry).toEqual(first);
    const revoked=createIssuerStatusActs({...options,authorize:async action=>action.action!=='begin'});
    await expect(revoked.publish(1)).rejects.toThrow('journal_denied');
    await expect(journal.finalize(first.operation,{...first.head,inventoryDigest:hash('b')})).rejects.toThrow('journal_conflict');
    submit(retry!.call.commitment);
    await acts.finalize(retry!.operation,retry!.head);
    await acts.finalize(first.operation,first.head);
    // The finished act reads as itself; it does not run twice.
    expect(await acts.publish(1)).toEqual(first);
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({sequence:2,count:1});
    for(const data of [null,{}])expect(await writeVaultRecord(options.vault as ReturnType<typeof sqliteVault>['vault'],
      owner,'credential.issued:'+origin.credentialDigest,data)).toMatchObject({ok:false,error:'immutable_issuance'});
    expect(await acts.readConfirmedHead(issuer,hash('4'))).toBeNull();
    expect(await acts.enqueue(operation,origin)).toBe('published');
  });
  it('moves the head on an empty intake: the commitment follows the clock, not the issuer’s activity',async()=>{
    const {acts,operation,origin,publish,journal,chainCommitment}=await setup();
    await acts.enqueue(operation,origin);
    await publish(1);
    const before=chainCommitment();
    const r=await publish(2);
    expect(r).toMatchObject({items:0,head:{sequence:3,count:1}});
    expect(chainCommitment()).not.toBe(before);
    expect((await publish(3))!.head).toMatchObject({sequence:4,count:1});
    expect((await journal.readFinalizedHead(issuer))?.head.sequence).toBe(4);
  });
  it('keeps the enrollment head as the only empty head: an issuer with no credential publishes nothing',async()=>{
    const {acts,operation,origin,journal,vault,chainCommitment}=await setup();
    const before=chainCommitment();
    expect(await acts.publish(1)).toBeNull();
    expect(await acts.publish(1)).toBeNull();
    expect(chainCommitment()).toBe(before);
    // Nothing was closed: the first origin is still taken by sequence 1.
    expect(await vault.readStored(owner,'vault:credential.publication:closing:1')).toBeNull();
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({sequence:1,count:0});
    expect(await acts.enqueue(operation,origin)).toBe('queued');
    expect(await acts.publish(1)).toMatchObject({items:1,head:{sequence:2,count:1}});
  });
  it('closes an intake before reading it: a late origin is refused and offered to the next sequence',async()=>{
    const {acts,operation,origin,options,vault,publish}=await setup();
    const other=hash('c');
    const slots=await acts.reserve(other,origin.policyDigest);
    const record={type:'ap.issuance.v1',digest:digest({slots}),issuedAt:'2026-12-21T12:00:00Z',policyDigest:origin.policyDigest};
    await vault.write({owner,resource:issuerStatusResources(digest({slots}) as Hex32).issued,data:record});
    const late={...origin,credentialDigest:digest({slots}) as Hex32,issuanceDigest:digest(record) as Hex32,slots};
    await acts.enqueue(operation,origin);
    // An act closed sequence 1 and stopped before its batch: the late offer cannot land beside it.
    await vault.writeGuarded(owner,'vault:credential.publication:closing:1',{issuer,sequence:1},{expectRev:-1});
    await expect(acts.enqueue(other,late)).rejects.toThrow();
    expect((await publish(1))!.items).toBe(1);
    expect(await createIssuerStatusActs(options).enqueue(other,late)).toBe('queued');
    expect(await publish(2)).toMatchObject({items:1,head:{sequence:3,count:2}});
  });
  it('suspends, reinstates and permanently revokes the same credential on both facets, each at a scheduled act',async()=>{
    const {acts,operation,origin,change,publish,journal,vault}=await setup();
    await acts.enqueue(operation,origin);
    await publish(1);
    for(const [n,action] of (['suspend','reinstate','revoke'] as const).entries()){
      expect(await acts.defer(change(action,n))).toEqual({outcome:'queued',sequence:n+2});
      // Kept, not applied: the history and the head wait for the scheduled act.
      const kept=await vault.readStored(owner,issuerStatusResources(origin.credentialDigest).resource);
      expect((kept?.data as {events:unknown[]}).events).toHaveLength(n);
      expect((await publish(n+2)).refused).toEqual([]);
      const after=await vault.readStored(owner,issuerStatusResources(origin.credentialDigest).resource);
      expect((after?.data as {events:{after:string}[]}).events.at(-1)?.after).toBe(['suspended','valid','revoked'][n]);
    }
    expect((await journal.readFinalizedHead(issuer))?.head).toMatchObject({sequence:5,count:1});
    expect(await acts.defer(change('reinstate',3))).toEqual({outcome:'refused',reason:'revoked'});
    expect(await acts.defer(change('revoke',2))).toEqual({outcome:'duplicate',sequence:5});
  });
  it('keeps a head’s inventory whole, uses it only when it is that head’s, and replays the records otherwise',async()=>{
    const {acts,options,vault,operation,origin,change,publish,submit}=await setup();
    await acts.enqueue(operation,origin);
    const {head}=await publish(1);
    const [copy]=await vault.livePrefix(owner,INVENTORY_PREFIX);
    expect(copy!.resource).toBe(INVENTORY_PREFIX+'2:'+head.inventoryDigest+':0000');
    const count=vi.fn(), said=vi.fn(), read=vi.spyOn(vault,'page');
    const fresh=()=>createIssuerStatusActs({...options,count,said});
    const statusRows=()=>read.mock.calls.filter(c=>c[1]==='vault:credential.status:').length;
    // A command and its urgent act start from the copy: no credential's records are enumerated.
    const suspend=change('suspend',0), by=fresh();
    expect(await by.defer(suspend)).toEqual({outcome:'queued',sequence:2});
    const urgent=await by.publish(2,{urgent:true});
    submit(urgent!.call.commitment);
    await by.finalize(urgent!.operation,urgent!.head);
    expect(statusRows()).toBe(0);
    expect(count.mock.calls.flat()).toContain('inventory_kept');
    expect((await fresh().keptRows(urgent!.head))?.[0]?.events).toHaveLength(1);
    // A copy that is not this head's inventory is refused, and the records answer.
    const name=INVENTORY_PREFIX+'3:'+urgent!.head.inventoryDigest+':0000';
    const kept=await vault.readStored(owner,name), old=await vault.readStored(owner,copy!.resource);
    await vault.writeGuarded(owner,name,old!.data,{expectRev:kept!.rev});
    expect(await fresh().keptRows(urgent!.head)).toBeNull();
    expect(said).toHaveBeenCalledWith('inventory_copy_refused');
    expect(await fresh().defer(change('reinstate',1))).toEqual({outcome:'queued',sequence:3});
    expect(statusRows()).toBe(1);
    // The scheduled act never starts from a copy.
    read.mockClear();
    await publish(3,fresh());
    expect(statusRows()).toBeGreaterThan(0);
  });
  it('applies a revocation kept in the same intake as its credential, and lets a revoke win a tie with a reinstatement',async()=>{
    const {acts,operation,origin,change,publish,authorizeStatus,vault}=await setup();
    await acts.enqueue(operation,origin);
    expect(await acts.defer(change('suspend',0))).toEqual({outcome:'queued',sequence:1});
    await publish(1);
    expect(await acts.defer(change('reinstate',1))).toMatchObject({outcome:'queued'});
    expect(await acts.defer(change('revoke',1))).toMatchObject({outcome:'queued'});
    const r=await publish(2);
    expect(r.refused).toEqual([{operationId:change('reinstate',1).operationId,reason:'revision_conflict'}]);
    const after=await vault.readStored(owner,issuerStatusResources(origin.credentialDigest).resource);
    expect((after?.data as {events:{after:string}[]}).events.map(e=>e.after)).toEqual(['suspended','revoked']);
    // Authority is asked again when the act applies a command; one that is denied then is left out and reported.
    const next=await setup();
    await next.acts.enqueue(next.operation,next.origin);
    await next.publish(1);
    await next.acts.defer(next.change('suspend',0));
    next.authorizeStatus.mockResolvedValueOnce('denied');
    expect((await next.publish(2)).refused).toEqual([{operationId:next.change('suspend',0).operationId,reason:'authority_denied'}]);
    expect(authorizeStatus).toHaveBeenCalled();
  });
});
