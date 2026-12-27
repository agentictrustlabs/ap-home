import { expect,it,vi } from 'vitest';
import { credentialDigestOf,type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { createPublicationObserver,type PublicationObserverOptions } from '../src/issuer-publication-observer.js';

const hash=(n:string)=>('0x'+n.repeat(64)) as Hex32;
const issuer='eip155:41:0x'+'a'.repeat(40), observerId='eip155:42:0x'+'b'.repeat(40);
const binding={issuer,observerId,sequence:7,receiptDigest:hash('1')};
const time=1800000000000;
const body={type:'IssuerPublicationObservationV1',...binding,observedAtMs:time,freshUntilMs:time+60_000};
const signature='0x1234';
function fixture() {
  const read=vi.fn<PublicationObserverOptions['chain']['readContract']>(async q=>
    q.address===observerId.slice(-42) && q.functionName==='isValidSignature' &&
    q.args[0]===credentialDigestOf(body) && q.args[1]===signature ? '0x1626ba7e' : '0xffffffff');
  const options:PublicationObserverOptions={issuer,observerId,now:()=>time,
    readObservation:async()=>({...body,signature}),
    readFinalizedHead:async()=>({
      authenticated:true,pending:false,finalized:true,observedAtMs:time,freshUntilMs:time+30_000,
      head:{type:'CredentialStatusHeadV1',issuer,sequence:7,count:2,inventoryDigest:hash('5')},
    }),
    chain:{getChainId:async()=>42,getCode:async()=>'0x6001',readContract:read,
      async getBlock(q) {
        const tip='blockTag' in q && q.blockTag==='latest';
        return {number:tip?10n:8n,hash:hash(tip?'d':'c'),timestamp:BigInt(time/1000-10)};
      },
    }};
  return {options,read};
}

it('binds the signed observation to the approved account at both chain states and the current issuer journal',async()=>{
  const {options,read}=fixture();
  const verify=createPublicationObserver(options);
  expect(await verify(binding)).toEqual({...binding,authenticated:true,independent:true,finalized:true,pending:false,
    observerRef:'sha256:'+credentialDigestOf({...body,signature}).slice(2),observedAtMs:time,freshUntilMs:time+30_000});
  expect(read.mock.calls.map(([q])=>q.blockNumber)).toEqual([8n,10n]);
  for(const patch of [{sequence:8},{receiptDigest:hash('2')},{issuer:observerId},{observerId:issuer}])
    expect(await verify({...binding,...patch})).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(await createPublicationObserver({...options,readFinalizedHead:async()=>null})(binding)).toBeNull();
  for(const observerId of [issuer,'eip155:41:0x'+'c'.repeat(40),issuer.replace(':41:',':42:')])
    expect(()=>createPublicationObserver({...options,observerId})).toThrow('invalid_observer_installation');
});

it('rejects caller verdicts, wrong signatures, non-contract observers and an unfinalized loss of authority',async()=>{
  const {options,read}=fixture();
  for(const change of [{signature:undefined,authenticated:true},{authenticated:true},{signature:'0x1337'},
      {freshUntilMs:time+300_001},{observedAtMs:time+1},{freshUntilMs:time}])
    expect(await createPublicationObserver({...options,readObservation:async()=>({...body,signature,...change})})(binding)).toBeNull();
  for(const code of ['0x','0xef0100'+'f'.repeat(40)] as const) {
    options.chain.getCode=async()=>code as Hex32;
    expect(await createPublicationObserver(options)(binding)).toBeNull();
  }
  options.chain.getCode=async()=>'0x6001';
  read.mockResolvedValueOnce(true);
  expect(await createPublicationObserver(options)(binding)).toBeNull();
  read.mockResolvedValueOnce('0x1626ba7e').mockResolvedValueOnce('0xffffffff');
  expect(await createPublicationObserver(options)(binding)).toBeNull();
});

it('fails closed on chain mismatch, stale finality, reorg, unavailable reads and expiration during verification',async()=>{
  const {options}=fixture();
  const get=options.chain.getBlock;
  const check=()=>createPublicationObserver(options)(binding);
  for(const bad of [{getChainId:async()=>41},{getBlock:async()=>{throw Error('RPC unavailable');}},
      {getBlock:async (q:Parameters<typeof get>[0])=>({...await get(q),timestamp:BigInt(time/1000-301)})},
      {getBlock:async (q:Parameters<typeof get>[0])=>({...await get(q),...('blockNumber' in q?{hash:hash('f')}:{})})}])
    expect(await createPublicationObserver({...options,chain:{...options.chain,...bad}})(binding)).toBeNull();
  options.now=vi.fn().mockReturnValueOnce(time).mockReturnValue(time+60_000);
  expect(await check()).toBeNull();
});

it('says one fixed word for each refused step, and none when it verifies (spec 466 L1)',async()=>{
  const {options,read}=fixture();
  const get=options.chain.getBlock;
  const word=async(change:Partial<PublicationObserverOptions>,chain:Partial<PublicationObserverOptions['chain']>={},ask=binding)=>{
    const said:string[]=[];
    const answer=await createPublicationObserver({...options,...change,chain:{...options.chain,...chain},said:w=>said.push(w)})(ask);
    return answer ? ['verified',...said] : said;
  };
  const witness=(change:object)=>({readObservation:async()=>({...body,signature,...change})});
  expect(await word({})).toEqual(['verified']);
  expect(await word({},{},{...binding,sequence:0})).toEqual(['witness_request_invalid']);
  // No witness at all is the asked port's word, not the verifier's.
  expect(await word({readObservation:async()=>null})).toEqual([]);
  expect(await word(witness({extra:1}))).toEqual(['witness_malformed']);
  expect(await word(witness({receiptDigest:hash('2')}))).toEqual(['witness_for_another_head']);
  expect(await word(witness({observedAtMs:time+1}))).toEqual(['witness_dated_ahead']);
  expect(await word(witness({freshUntilMs:time}))).toEqual(['witness_expired']);
  expect(await word(witness({freshUntilMs:time+300_001}))).toEqual(['witness_life_too_long']);
  expect(await word({},{getChainId:async()=>41})).toEqual(['commons_wrong_chain']);
  expect(await word({},{getBlock:async q=>({...await get(q),number:0n})})).toEqual(['commons_head_invalid']);
  expect(await word({},{getBlock:async q=>({...await get(q),timestamp:BigInt(time/1000+1)})})).toEqual(['commons_head_ahead']);
  expect(await word({},{getBlock:async q=>({...await get(q),timestamp:BigInt(time/1000-300)})})).toEqual(['commons_head_stale']);
  expect(await word({},{getCode:async()=>undefined})).toEqual(['commons_account_not_contract']);
  read.mockResolvedValueOnce('0xffffffff');
  expect(await word({})).toEqual(['commons_signature_refused']);
  expect(await word({readFinalizedHead:async()=>null})).toEqual(['town_head_unavailable']);
  const local=await options.readFinalizedHead(issuer);
  expect(await word({readFinalizedHead:async()=>({...local!,head:{...local!.head,sequence:8}})})).toEqual(['town_head_moved']);
  // A Commons block arrives during every reading: `latest` is a new block each time it is asked.
  let tips=0;
  const moving=async (q:Parameters<typeof get>[0])=>'blockTag' in q && q.blockTag==='latest'
    ? {number:BigInt(10+ ++tips),hash:hash('e'),timestamp:BigInt(time/1000-5)} : get(q);
  expect(await word({},{getBlock:moving})).toEqual(['commons_head_moved']);
  expect(tips).toBe(6);
  expect(await word({readFinalizedHead:async()=>({...local!,freshUntilMs:time})})).toEqual(['witness_aged_out']);
  expect(await word({},{getBlock:async()=>{throw Error('RPC unavailable');}})).toEqual(['witness_verifier_failed']);
  // A port that throws while saying a word changes no answer.
  expect(await createPublicationObserver({...options,said:()=>{throw Error('x');},timed:()=>{throw Error('y');}})(binding)).not.toBeNull();
  const steps:string[]=[];
  await createPublicationObserver({...options,timed:s=>steps.push(s)})(binding);
  expect(steps).toEqual(['witness_read','commons_head','commons_signature','town_head','commons_exit']);
});

it('makes the same reading again when a Commons block arrives during it, three times at most (spec 466)',async()=>{
  const {options,read}=fixture();
  const get=options.chain.getBlock;
  const asked=vi.fn(options.readObservation), local=vi.fn(options.readFinalizedHead);
  // One block arrives, between the first reading's entry and its exit. The second reading is whole and consistent.
  let tips=0;
  const once=async (q:Parameters<typeof get>[0])=>'blockTag' in q && q.blockTag==='latest' && ++tips>1
    ? {number:11n,hash:hash('e'),timestamp:BigInt(time/1000-5)} : get(q);
  let again=0;
  const said:string[]=[];
  const verify=(readings?:number)=>createPublicationObserver({...options,readObservation:asked,readFinalizedHead:local,
    chain:{...options.chain,getBlock:once},said:w=>said.push(w),readAgain:()=>{again++;},...(readings?{readings}:{})});
  expect(await verify()(binding)).toMatchObject({...binding,authenticated:true,finalized:true,freshUntilMs:time+30_000});
  expect({again,said}).toEqual({again:1,said:[]});
  // The witness is asked for once. Everything read from a chain is read again: the signature at the new head too.
  expect(asked).toHaveBeenCalledTimes(1);
  expect(local).toHaveBeenCalledTimes(2);
  expect(read.mock.calls.map(([q])=>q.blockNumber)).toEqual([8n,10n,8n,11n]);
  // One reading allowed: the refusal is final at once.
  tips=0; again=0;
  expect(await verify(1)(binding)).toBeNull();
  expect({again,said}).toEqual({again:0,said:['commons_head_moved']});
  // A reading made again starts from a new clock time: a witness that expired meanwhile is refused, not kept.
  tips=0; said.length=0;
  let clock=time;
  const late=createPublicationObserver({...options,now:()=>clock,chain:{...options.chain,
    getBlock:async q=>{ if ('blockNumber' in q) clock=time+60_000; return once(q); }},said:w=>said.push(w)});
  expect(await late(binding)).toBeNull();
  expect(said).toEqual(['witness_expired']);
  // No other refusal is read again.
  read.mockClear();
  read.mockResolvedValueOnce('0xffffffff');
  expect(await createPublicationObserver({...options,readAgain:()=>{throw Error('never');}})(binding)).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  for (const readings of [0,6,1.5]) expect(()=>createPublicationObserver({...options,readings})).toThrow('invalid_observer_installation');
});
