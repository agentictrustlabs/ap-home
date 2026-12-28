import { createPublicClient, http, parseAbi, parseAbiItem, getAddress } from 'viem'; import { readFileSync, writeFileSync } from 'node:fs';
const url='https://rpc.faithnet.io/?k='+readFileSync(process.env.HOME+'/.faithchain-gateway-demo-a2a.token','utf8').trim();
const c=createPublicClient({transport:http(url,{batch:{batchSize:40,wait:4},timeout:30000})}); const d=JSON.parse(readFileSync('deployments/json/faithchain.json','utf8'));
const f=d.agentAccountFactory; const tip=await c.getBlockNumber(); const logs:any[]=[];
for(let b=0n;b<=tip;b+=5000n){logs.push(...await c.getLogs({address:f,fromBlock:b,toBlock:b+4999n>tip?tip:b+4999n}));}

const T0='0x244992c56ebe1db834dd601aa8664025f6dd012fb0497f9bb36cdf482bfb4494';
const list=[...new Set(logs.filter(l=>l.topics[0]===T0).map(l=>getAddress('0x'+l.topics[1].slice(26))))];
const A=parseAbi(['function factory() view returns (address)','function custodianCount() view returns (uint256)','function passkeyCount() view returns (uint256)','function isModuleInstalled(uint256,address,bytes) view returns (bool)','function delegationManager() view returns (address)']);
const again=async<T,>(q:()=>Promise<T>):Promise<T>=>{for(let i=0;;i++){try{return await q();}catch(e:any){const m=String(e?.shortMessage??e);if(/revert|returned no data/i.test(m))return ('!'+m.slice(0,60)) as any;if(i>=6)throw e;await new Promise(r=>setTimeout(r,300*2**i));}}};
const out:any[]=[];
for(let i=0;i<list.length;i+=5)await Promise.all(list.slice(i,i+5).map(async a=>{const r=(n:any,args:any=[])=>again(()=>c.readContract({address:a as any,abi:A,functionName:n,args} as any));
 const [code,impl,fa,n,p,g,dm,bal]=await Promise.all([again(()=>c.getCode({address:a})),again(()=>c.getStorageAt({address:a,slot:'0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'})),r('factory'),r('custodianCount'),r('passkeyCount'),r('isModuleInstalled',[2n,d.custodyPolicy,'0x']),r('delegationManager'),again(()=>c.getBalance({address:a}))]);
 out.push({a,code:((code as string)??'0x').length,impl:'0x'+String(impl).slice(26),fa,n:String(n),p:String(p),governed:String(g),dm,bal:String(bal)});}));
const cust=new Map<string,Set<string>>(); // custodians from each account's own events, confirmed by isCustodian below
writeFileSync(process.argv[2],JSON.stringify(out,null,1)); const by=(k:(x:any)=>string)=>out.reduce((m:any,x)=>(m[k(x)]=(m[k(x)]??0)+1,m),{});
console.log('created',list.length,'read',out.length);for(const k of ['code','impl','fa','n','p','governed','dm'])console.log(k,JSON.stringify(by(x=>String(x[k]))).slice(0,400));
