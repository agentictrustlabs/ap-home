import { createPublicClient, http, getAddress } from 'viem'; import { privateKeyToAddress } from 'viem/accounts'; import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
const H=process.env.HOME!; const url='https://rpc.faithnet.io/?k='+readFileSync(H+'/.faithchain-gateway-demo-a2a.token','utf8').trim();
const c=createPublicClient({transport:http(url,{timeout:30000})}); const d=JSON.parse(readFileSync('deployments/json/faithchain.json','utf8')); const acc=JSON.parse(readFileSync(process.argv[2],'utf8'));
const tip=await c.getBlockNumber(); const own=new Map<string,string[]>(); let raw:any;
// custodians: every CustodianAdded/Removed on the accounts themselves
const {agentAccountAbi}=await import('@agenticprimitives/agent-account'); const ev=(agentAccountAbi as any[]).filter(x=>x.type==='event'&&/Custodian/.test(x.name)); console.log(ev.map(e=>e.name+'('+e.inputs.map((i:any)=>i.type+(i.indexed?'*':''))+')').join(' '));
for(let b=0n;b<=tip;b+=5000n){const ls=await c.getLogs({events:ev as any,fromBlock:b,toBlock:b+4999n>tip?tip:b+4999n}) as any[]; for(const l of ls){const k=getAddress(l.address); const who=getAddress(Object.values(l.args).find((x:any)=>/^0x[0-9a-fA-F]{40}$/.test(String(x))&&String(x).toLowerCase()!==k.toLowerCase()) as string); own.set(k,[...(own.get(k)??[]),(/Removed/.test(l.eventName)?'-':'+')+who]);}}
for(const a of acc){const set=new Set<string>(); for(const e of own.get(getAddress(a.a))??[]) e[0]==='+'?set.add(e.slice(1)):set.delete(e.slice(1)); a.owners=[...set];}
// keys on this machine: addresses only, nothing printed or stored but the address
const have=new Map<string,string>(); const files=[...readdirSync(H).filter(f=>/^\.(faithchain|hopechain|ap-|demo).*key|persona/i.test(f)).map(f=>H+'/'+f),H+'/.config/ap-church/personas.local.json',H+'/.config/ap-church/calvary.local.json',H+'/.config/ap-church/roster-additional.local.json',...['apps/home/.env.local','apps/home/.env','apps/agent-runtime/.dev.vars'].flatMap(f=>[f,'/home/barb/ap-home/'+f])];
for(const f of files){if(!existsSync(f)||!statSync(f).isFile())continue; for(const m of readFileSync(f,'utf8').matchAll(/\b(?:0x)?([0-9a-fA-F]{64})\b/g)){try{const a=privateKeyToAddress(('0x'+m[1]) as any); if(!have.has(a))have.set(a,f.replace(H,'~'));}catch{}}}
const g=new Map<string,number>(); for(const a of acc) for(const o of a.owners) g.set(o,(g.get(o)??0)+1);
console.log('accounts without a known owner',acc.filter((a:any)=>a.owners.length!==1).length,'distinct owners',g.size,'local keys',have.size);
let mine=0; const cls:Record<string,[number,number]>={}; for(const [o,n] of g){const k=have.get(o)??'not on this machine'; cls[k]=[(cls[k]?.[0]??0)+1,(cls[k]?.[1]??0)+n];} console.log(cls);
console.log('top owners',[...g].sort((a,b)=>b[1]-a[1]).slice(0,12).map(([o,n])=>o.slice(0,10)+':'+n+(have.has(o)?'*':'')).join(' '));
writeFileSync(process.argv[2],JSON.stringify(acc,null,1));
