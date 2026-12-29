import {keccak256,encodeFunctionData,parseAbi} from 'viem';
const [url,json]=[process.env.U!,JSON.parse(process.env.J!)];let n=0;
const rpc=async(method:string,params:unknown[])=>{const r=await(await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++n,method,params})})).json() as any;if(r.error)throw Error(r.error.message);return r.result};
const slot='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',h=await rpc('eth_blockNumber',[]);
const hash=async(a:string)=>keccak256(await rpc('eth_getCode',[a,h]));
const abi=parseAbi(['function accountBootstrap() view returns (address)','function accountImplementation() view returns (address)','function custodyPolicy() view returns (address)']);
const F=json.agentAccountFactory;const get=async(functionName:any)=>'0x'+(await rpc('eth_call',[{to:F,data:encodeFunctionData({abi,functionName})},h])).slice(26);
console.log('chain',Number(await rpc('eth_chainId',[])),'block',Number(h),'genesis',(await rpc('eth_getBlockByNumber',['0x0',false])).hash);
const all:Record<string,string>={factory:F,bootstrap:await get('accountBootstrap'),custody:await get('custodyPolicy'),implementation:await get('accountImplementation'),manager:json.delegationManager,timestamp:json.timestampEnforcer,allowedTargets:json.allowedTargetsEnforcer,allowedMethods:json.allowedMethodsEnforcer};
for(const [k,a0] of Object.entries(all)){const a=a0.toLowerCase(),w='0x'+(await rpc('eth_getStorageAt',[a,slot,h])).slice(26);const p=!/^0x0*$/.test(w);console.log(k,a,await hash(a),p?w+' '+await hash(w):'')}
