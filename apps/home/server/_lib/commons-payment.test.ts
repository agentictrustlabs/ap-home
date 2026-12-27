import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeAbiParameters, namehash, pad, parseAbiParameters, toEventSelector, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { encodeDeskRequest, estateIdOfTreasury, kindHash, nameBind } from '../../src/lib/estate-services';
import { commonsPayment } from './commons-payment';

const gateway = 'https://commons.example.invalid/';
vi.mock('./commons-price', () => ({ commonsGateway: async () => 'https://commons.example.invalid/' }));
afterEach(() => vi.unstubAllGlobals());
const address = (n:number): Address => toHex(n, {size:20});
const hash = (n:number) => toHex(n, {size:32});
const [owner, treasury, bridge, credits, desk, me, coin] = [1,2,3,4,5,6,7].map(address);
const [tx, delivered, returned, out, back] = [10,11,12,13,14].map(hash);
const config = { chainId:11, commonsChainId:22, coin, bridge, credits, desk, services:address(8),
  commonsSubregistries:{me}, namingUrl:null };
const input = { coin:config, treasury, owner, label:'sample', tld:'me', tx, localRpc:'https://town.example.invalid/' };
const ticket = { parentNode:namehash('me'), label:input.label, owner, payer:desk, price:10n, domain:zeroHash, expiry:500n, nonce:hash(50) };
const node = nameBind(ticket.parentNode, ticket.label);

function log(address:Address, signature:string, topics:Hex[], data:Hex) {
  return { address, topics:[toEventSelector(signature),...topics.map(v=>pad(v))], data };
}
const tuple = '(uint8,uint64,uint64,uint64,address,address,uint256,bytes)';
function sent(id:Hex, src:bigint, dst:bigint, from:Address, to:Address, data:Hex) {
  return log(bridge, 'MessageSent(bytes32,uint64,address,address,uint256,'+tuple+')',[id,toHex(dst),from],
    encodeAbiParameters(parseAbiParameters(`address,uint256,${tuple}`), [to,10n,[1,7n,src,dst,from,to,10n,data]]));
}
function received(id:Hex, src:bigint, to:Address) {
  return log(bridge,'MessageReceived(bytes32,uint64,address,uint256)',[id,toHex(src),to],hash(10));
}
function receipt(transactionHash:Hex, rows:ReturnType<typeof log>[]) {
  const block = {transactionHash,blockNumber:'0x8ff',blockHash:hash(99)};
  return {...block,status:'0x1',logs:rows.map((item,i)=>({...item,...block,logIndex:toHex(i),removed:false}))};
}

// Exercise the real RPC codec, receipt decoder, source ticket and event bindings.
function setup({ self=false, claim=false }={}) {
  const payer = self ? owner : treasury;
  const paid = log(credits,'Paid(bytes32,bytes32,address,uint64,address,bytes32,uint256,bytes32)',
    [estateIdOfTreasury(treasury),hash(17),owner],
    encodeAbiParameters(parseAbiParameters('uint64,address,bytes32,uint256,bytes32'),[22n,desk,kindHash('naming'),10n,out]));
  const source = receipt(tx,[
    sent(out,11n,22n,self ? owner : credits,desk,encodeDeskRequest(ticket,'0x1234',self ? zeroAddress : treasury)),
    ...(self ? [] : [paid]),
  ]);
  const dest = receipt(delivered,[received(out,11n,desk),...(claim ? [
    log(me,'NamePurchased(address,address,bytes32,string,uint256,bytes32)',[owner,desk,node],
      encodeAbiParameters(parseAbiParameters('string,uint256,bytes32'),[ticket.label,10n,zeroHash])),
    log(desk,'NameClaimedFrom(uint64,address,bytes32,string,uint256)',[toHex(11),payer,node],
      encodeAbiParameters(parseAbiParameters('string,uint256'),[ticket.label,10n])),
  ] : [
    sent(back,22n,11n,desk,payer,'0x'),
    log(desk,'Refunded(uint64,address,uint256,bytes32,bytes)',[toHex(11),payer],
      encodeAbiParameters(parseAbiParameters('uint256,bytes32,bytes'),[10n,back,'0x4321'])),
  ])]);
  const refund = receipt(returned,[received(back,22n,payer),
    log(coin,'Transfer(address,address,uint256)',[zeroAddress,payer],hash(10))]);
  const state = {source,dest,refund,spent:true,refundSpent:true,noLogs:false,wrongChain:false,wrongHit:false,
    sent:true,lookups:0,scoped:true};
  vi.stubGlobal('fetch',async (url:string,init:RequestInit) => {
    const {id,method,params}=JSON.parse(String(init.body));
    const commons=String(url)===gateway;
    if (!commons && String(url)!==input.localRpc) throw Error('unexpected host');
    const reply=(result:unknown)=>Response.json({jsonrpc:'2.0',id,result});
    if (method==='eth_chainId') return reply(toHex(commons && !state.wrongChain ? 22 : 11));
    if (method==='eth_blockNumber') return reply('0x900');
    if (method==='eth_call') {
      const spent = params[1]==='0x900';
      return reply(hash((spent ? (commons ? state.spent : state.refundSpent) : state.sent) ? 1 : 0));
    }
    if (method==='eth_getTransactionReceipt')
      return reply(commons ? (params[0]===delivered ? dest : null) : params[0]===tx ? source : params[0]===returned ? refund : null);
    if (method==='eth_getLogs') {
      state.lookups++;
      const q=params[0];
      state.scoped &&= q.address===bridge && q.topics[1]===(commons?out:back) && Number(q.toBlock)-Number(q.fromBlock)<1024;
      const hit=(commons?dest:refund).logs[0]!;
      return reply(state.noLogs?[]:[state.wrongHit ? {...hit,blockHash:hash(777)} : hit]);
    }
    throw Error('unexpected method');
  });
  return state;
}

describe('Commons purchase receipt',()=>{
  it('stands by for a payment on its way, and answers when it lands or when its time is up (spec 466 L33)',async()=>{
    const s=setup({self:false}),req={...input,treasury};
    s.spent=false;
    setTimeout(()=>{s.spent=true;s.refundSpent=false;},250);
    expect(await commonsPayment(req,3_000)).toEqual({state:'refunding'});
    s.spent=false;
    const at=Date.now();
    expect(await commonsPayment(req,300)).toEqual({state:'pending'});
    expect(Date.now()-at).toBeLessThan(1_500);
  });
  it.each([true,false])('requires both mint and delivery to the exact refund recipient (self=%s)',async self=>{
    const s=setup({self});
    const req={...input,treasury:self?null:treasury};
    s.spent=false;
    expect(await commonsPayment(req)).toEqual({state:'pending'});
    expect(s.lookups).toBe(0);
    s.spent=true;
    s.refundSpent=false;
    expect(await commonsPayment(req)).toEqual({state:'refunding'});
    s.refundSpent=true;
    expect(await commonsPayment(req)).toEqual({state:'refunded'});
    expect(s.scoped).toBe(true);
    expect(s.lookups).toBe(3);
    s.refund.logs[1]!.topics[2]=pad(address(88));
    expect(await commonsPayment(req)).toEqual({state:'unavailable'});
  });

  it('checks the registrar event and the desk claim in the same successful receipt',async()=>{
    const s=setup({claim:true});
    expect(await commonsPayment(input)).toEqual({state:'claimed'});
    s.dest.logs[1]!.topics[1]=pad(address(9));
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
    s.dest.logs.splice(1,1);
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
  });

  it('rejects a different label, owner, treasury, top-level name, chain or source transaction',async()=>{
    const s=setup();
    for (const patch of [{owner:address(9)},{label:'other'},{tld:'org'},{treasury:address(10)},{treasury:null},{tx:hash(900)}])
      expect(await commonsPayment({...input,...patch})).toEqual({state:'unavailable'});
    s.wrongChain=true;
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
  });

  it('fails closed on missing, ambiguous or inconsistent source evidence',async()=>{
    const s=setup();
    s.sent=false;
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
    s.sent=true;
    s.source.logs.push(s.source.logs[0]!);
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
    s.source.logs.pop();
    s.source.logs.pop();
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
  });

  it('does not report payment success from a spent flag, missing history or another block',async()=>{
    const s=setup();
    s.noLogs=true;
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
    s.noLogs=false;
    s.wrongHit=true;
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
    s.wrongHit=false;
    s.dest.status='0x0';
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
    s.dest.status='0x1';
    s.dest.logs[2]!.topics[2]=pad(address(12));
    expect(await commonsPayment(input)).toEqual({state:'unavailable'});
  });
});
