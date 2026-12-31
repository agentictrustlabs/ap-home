// Run from a clean estate checkout. Preview is local. --run only stages the
// selected declaration and runtime config after independent readbacks.
import { credentialDigestOf,verifyStatusRevision } from '@agenticprimitives/verifiable-credentials';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { readFileSync,writeFileSync,renameSync,rmSync,mkdtempSync } from 'node:fs';
import { join,resolve,dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPublicClient,http } from 'viem';
import { publicationConfig,installPublisher } from '../lib/install-issuer-publication.mts';
import { publicationPlan,checkCommitment,checkPublication,type InstallationPlan,type Snapshot } from '../lib/estate-publication.mts';
import { checkIssuerPublication,readIssuerResource } from '../lib/issuer-check.mts';
import { setWranglerVar,wranglerVars } from '../estate-shape.mts';
import type { ProfileReader } from '../../apps/vault/src/issuer-publication-journal.ts';
import { CHAIN_POLL_MS } from '../lib/chain-poll.mts';

const read=(path:string)=>JSON.parse(readFileSync(path,'utf8'));
function requireThat(ok:unknown,why:string):asserts ok { if (!ok) throw Error(why); }


export function runtimePins(plan:InstallationPlan) {
  return {service:plan.pins.service,installation:plan.installation,revision:plan.pins.revision};
}

export function stageBinding(source:string,p:InstallationPlan) {
  const id=p.pins.estate;
  const sections=source.split(/(?=^\s*\[{1,2}env\.)/m);
  const env=sections.filter(s=>s.trimStart().startsWith('[env.'+id+']'));
  const vars=sections.filter(s=>s.trimStart().startsWith('[env.'+id+'.vars]'));
  requireThat(env.length===1 && vars.length===1,'ambiguous_runtime_config');
  const runtime=/^\s*name\s*=\s*["']([a-z0-9-]+)["']/m.exec(env[0]!)?.[1];
  requireThat(runtime && runtime!==p.pins.service,'missing_runtime_name');
  const bindings=sections.filter(s=>s.trimStart().startsWith('[[env.'+id+'.') &&
    /^\s*binding\s*=\s*['"](?:ISSUER_STATUS_VAULT|ISSUER_STATUS_REVISION|ISSUER_PUBLICATION)['"]/m.test(s));
  const section='[[env.'+id+'.services]]\nbinding = "ISSUER_PUBLICATION"\nservice = "'+p.pins.service+'"';
  requireThat(bindings.length===0 || (bindings.length===1 && bindings[0]!.trim()===section),'conflicting_publication_service');
  return {runtime,toml:bindings.length===1?source:source.trimEnd()+'\n\n'+section+'\n'};
}

type Metadata = (path:string)=>Promise<any>;
function provider():Metadata {
  const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token}=process.env;
  requireThat(account && /^[a-f0-9]{32}$/.test(account) && token,'provider_read_access_required');
  return async path=>{
    const res=await fetch('https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/'+path,{
      redirect:'manual',headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(15000)});
    requireThat(res.status===200 && !res.redirected,'provider_read_failed');
    if (/^scripts\/[a-z0-9-]+$/.test(path)) {
      const form=await res.formData();
      const modules=[...form.entries()].filter(([name])=>/\.m?js$/.test(name));
      requireThat(modules.length===1,'unexpected_worker_modules');
      const body=modules[0]![1];
      const raw=typeof body==='string'?Buffer.from(body):Buffer.from(await body.arrayBuffer());
      return createHash('sha256').update(raw).digest('hex');
    }
    const data=await res.json() as {success:boolean;result:unknown};
    requireThat(data.success===true && data.result,'provider_read_failed');
    return data.result;
  };
}

export async function checkPrivateService(plan:InstallationPlan,runtime:string|undefined,version:string,active:boolean,get:Metadata,moduleHash:string) {
  const {service,vpcServiceId}=plan.pins;
  const base='scripts/'+service;
  const [settings,sub,domains,live,current]=await Promise.all([
    get(base+'/settings'), get(base+'/subdomain'),get('domains?service='+service),
    get(base+'/deployments'), runtime ? get('scripts/'+runtime+'/settings') : undefined,
  ]);
  const versions=live.deployments?.[0]?.versions;
  requireThat(version && versions?.length===1 && versions[0].percentage===100 && versions[0].version_id===version &&
    sub.enabled===false && sub.previews_enabled===false && !domains.some((d:any)=>d.service===service),'wrong_private_publisher');
  requireThat((await get(base))===moduleHash,'private_publisher_code_mismatch');
  const after=(await get(base+'/deployments')).deployments?.[0]?.versions;
  requireThat(after?.length===1 && after[0].percentage===100 && after[0].version_id===version,'publisher_version_changed');
  const bindings=settings.bindings;
  requireThat(bindings.length===3 && bindings.some((b:any)=>b.name==='INSTALLATION' && b.type==='plain_text' && b.text===plan.installation) &&
    bindings.some((b:any)=>b.name==='PUBLICATION_VPC' && b.type==='vpc_service' && b.service_id===vpcServiceId) &&
    bindings.some((b:any)=>b.name==='PUBLICATION_CALLER' && b.type==='secret_text'),'publisher_binding_mismatch');
  if(!runtime)return;
  const value=(name:string)=>current.bindings.find((b:any)=>b.type==='plain_text' && b.name===name)?.text;
  const issuer=JSON.parse(value('ISSUER'));
  requireThat(['vault','bootstrap'].includes(issuer.statusMode) &&
    credentialDigestOf({...issuer,statusMode:'vault'})===credentialDigestOf(plan.pins.issuer) &&
    value('CHAIN_ID')===String(plan.pins.profile.chainId) &&
    value('PROFILE_RESOLVER')?.toLowerCase()===plan.pins.profile.resolver,'runtime_issuer_changed');
  if(active) {
    requireThat(credentialDigestOf(JSON.parse(value('ISSUER')))===credentialDigestOf(plan.pins.issuer) &&
      credentialDigestOf(JSON.parse(value('ISSUER_PUBLICATION_PINS')))===credentialDigestOf(runtimePins(plan)),
    'runtime_publisher_pins_changed');
  }
  const bound=current.bindings.filter((b:any)=>b.name==='ISSUER_PUBLICATION');
  requireThat(!current.bindings.some((b:any)=>['AKCS_ISSUER_TOKEN','ISSUER_STATUS_VAULT','ISSUER_STATUS_REVISION'].includes(b.name)) &&
    current.bindings.some((b:any)=>b.name==='ESTATE_ID' && b.text===plan.pins.estate) &&
    current.bindings.some((b:any)=>b.name==='BROKER_ISS' && b.text===plan.pins.origin) &&
    ((!active && !bound.length) || (bound.length===1 && bound[0].type==='service' && bound[0].service===service && !bound[0].entrypoint)),
  'runtime_binding_mismatch');
}

async function verifyResources(plan:InstallationPlan,rpcUrl:string,usv:string|undefined,sample?:Snapshot) {
  const {origin,issuer}=plan.pins;
  const lists:Record<string,string>={};
  // A staging snapshot contains only public, signed list bodies. The DID and
  // on-chain facets are always obtained independently from this estate.
  const report=await checkIssuerPublication({issuer,homeOrigin:origin,rpcUrl,usv,async fetchText(url) {
    const purpose=Object.entries(plan.routes).find(([,route])=>route===url)?.[0];
    if (!purpose) return readIssuerResource(url);
    const mediaType=purpose==='token'?'application/statuslist+jwt':'application/vc+jwt';
    const answer=sample ? {status:200,mediaType,text:sample.lists[url]!} : await readIssuerResource(url);
    lists[url]=answer.text;
    return answer;
  }});
  requireThat(report.document.ok && report.lists.length===3 && report.lists.every(r=>r.ok && r.entries>=131072),'facet_or_list_failed');
  const revision=sample ? {text:sample.revision,status:200,mediaType:'application/ap-status-revision+jwt'} :
    await readIssuerResource(origin+'/status/revision');
  requireThat(revision.status===200 && revision.mediaType==='application/ap-status-revision+jwt','revision_unavailable');
  const token=JSON.parse(Buffer.from(lists[plan.routes.token]!.split('.')[1]!,'base64url').toString('utf8'));
  await checkPublication(plan,sample??{lists,revision:revision.text,validFrom:token.iat*1000,validUntil:token.exp*1000},
    verifyStatusRevision);
}

export function stageCheckout(root:string,plan:InstallationPlan,expected:string,approved:string) {
  const id=plan.pins.estate;
  const path=join(root,'estates',id+'.estate.json');
  const config=join(root,'apps/agent-runtime/wrangler.toml');
  const before=readFileSync(config,'utf8'),declaration=readFileSync(path,'utf8');
  const current=JSON.parse(declaration);
  const check=publicationPlan(current,wranglerVars(config,id),{
    type:plan.pins.type,estate:id,vpcServiceId:plan.pins.vpcServiceId,revision:plan.pins.revision,
    resolver:plan.pins.profile.resolver,predicate:plan.pins.profile.predicate,head:plan.head,
  });
  requireThat(before===expected && plan.approval===approved && approved===check.approval &&
    (!current.issuerPublication || current.issuerPublication.installation===plan.installation),'approval_or_checkout_changed');
  const {toml}=stageBinding(before,plan);
  const tmp=mkdtempSync(join(dirname(config),'.publication-'));
  try {
    const staged=join(tmp,'wrangler.toml');
    writeFileSync(staged,toml);
    const value=JSON.stringify(plan.pins.issuer);
    requireThat(!/['\n\r]/.test(value),'invalid_issuer_declaration');
    setWranglerVar(staged,id,'ISSUER',value);
    requireThat(wranglerVars(staged,id).ISSUER===value,'invalid_staged_issuer');
    current.issuer=plan.pins.issuer;
    current.issuerPublication=runtimePins(plan);
    const pins=JSON.stringify(current.issuerPublication);
    const prior=wranglerVars(staged,id).ISSUER_PUBLICATION_PINS;
    requireThat(!prior || prior===pins,'existing_publication_pin_changed');
    setWranglerVar(staged,id,'ISSUER_PUBLICATION_PINS',pins);
    requireThat(wranglerVars(staged,id).ISSUER_PUBLICATION_PINS===pins,'invalid_staged_pins');
    const next=JSON.stringify(current,null,2)+'\n';
    if (readFileSync(staged,'utf8')===before && next===declaration) return 'unchanged';
    writeFileSync(join(tmp,'estate'),next);
    requireThat(readFileSync(config,'utf8')===before && readFileSync(path,'utf8')===declaration,'checkout_changed');
    renameSync(staged,config);
    try {renameSync(join(tmp,'estate'),path);}
    catch(error) {writeFileSync(config,before);throw error;}
    return 'staged';
  } finally {rmSync(tmp,{recursive:true,force:true});}
}

async function main() {
  const {values:a}=parseArgs({options:{
    estate:{type:'string'},manifest:{type:'string'},run:{type:'boolean'},approve:{type:'string'},
    'install-private':{type:'boolean'},'caller-file':{type:'string'},
    check:{type:'boolean'},snapshot:{type:'string'},version:{type:'string'},
  }});
  requireThat(a.estate && /^[a-z][a-z0-9-]{1,30}$/.test(a.estate) && a.manifest && !(a.run && a.check),'usage');
  const path='apps/agent-runtime/wrangler.toml';
  const before=readFileSync(path,'utf8'),vars=wranglerVars(path,a.estate);
  const plan=publicationPlan(read('estates/'+a.estate+'.estate.json'),vars,read(a.manifest));
  const {runtime}=stageBinding(before,plan);
  if(a['install-private']) {
    requireThat(!a.check && !a.version && !a.snapshot,'invalid_private_install');
    if(!a.run) {
      requireThat(!a.approve && !a['caller-file'],'preview_arguments');
      console.log(JSON.stringify(await installPublisher(plan)));
      return;
    }
    requireThat(a.approve && a['caller-file'],'private_install_approval_missing');
    const get=provider();
    console.log(JSON.stringify(await installPublisher(plan,{approve:a.approve,callerFile:a['caller-file'],get,
      verify:(version,hash)=>checkPrivateService(plan,undefined,version,false,get,hash)})));
    return;
  }
  requireThat(!a['caller-file'],'unexpected_private_caller');
  if (!a.run && !a.check) {
    requireThat(!a.approve && !a.snapshot,'preview_arguments');
    console.log(JSON.stringify({...plan,worker:publicationConfig(plan)},null,2));
    return;
  }
  requireThat(a.version && (a.check ? !a.snapshot && !a.approve : a.approve===plan.approval && a.snapshot),
    'approval_or_release_missing');
  const rpcUrl=process.env.ESTATE_PUBLICATION_RPC_URL;
  requireThat(rpcUrl && new URL(rpcUrl).protocol==='https:','approved_rpc_required');
  const client=createPublicClient({ pollingInterval: CHAIN_POLL_MS,transport:http(rpcUrl,{fetchOptions:{redirect:'manual'}})});
  const commit=()=>checkCommitment(plan,client as unknown as ProfileReader);
  await commit();
  const {moduleHash}=await installPublisher(plan);
  await checkPrivateService(plan,runtime,a.version,!!a.check,provider(),moduleHash);
  await verifyResources(plan,rpcUrl,vars.UNIVERSAL_SIGNATURE_VALIDATOR,a.run?read(a.snapshot!):undefined);
  const final=await commit();
  const state=a.check?'verified':stageCheckout('.',plan,before,a.approve!);
  console.log(JSON.stringify({estate:a.estate,state,installation:plan.installation,block:final.block.toString(),blockHash:final.blockHash}));
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main().catch(error=>{
  const reason=String(error?.message);
  console.error(/^[a-z_]{3,60}$/.test(reason)?reason:'publication_check_failed');
  process.exitCode=1;
});
