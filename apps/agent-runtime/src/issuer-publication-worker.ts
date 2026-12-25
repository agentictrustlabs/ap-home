// The serving side of one issuer station's status publication (spec 462 §6,
// ap-federation spec 464 §4). The station is the operator's
// `PUBLICATION_STATION`; its names come from the station table and its
// issuer and revision key from the approved pin. This Worker holds no key
// and supplies no bytes to sign: it answers the private publisher's
// questions from the issuer vault and verifies what comes back.
import {WorkerEntrypoint,DurableObject} from 'cloudflare:workers';
import {credentialDigestOf,verifyStatusRevision} from '@agenticprimitives/verifiable-credentials';
import {statusListUrl} from '@ap-home/shared/estate-issuer';
import {publicationStation,type PublicationStation} from './issuer-publication-stations.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Env=any;
// The pilot's two issuers on AP Commons. Each station publishes for its own
// account only; a station with no row here is an installation error.
const accounts:Record<PublicationStation['type'],string>={
 EmailVerified:'eip155:3431798:0xbbf267acf0c857ee97d60bc6ba1302d552626e0f',
 NameRegistered:'eip155:3431798:0x9bb8f45b79e2c09800c7b400a2543e85cbda2d20',
};
function names(env:Env){
 const station=publicationStation(env.PUBLICATION_STATION);
 const {origin}=station;
 const routes={
  suspension:statusListUrl(origin,station.jose,'suspension'),
  revocation:statusListUrl(origin,station.jose,'revocation'),
  token:statusListUrl(origin,station.sdJwt,'token'),
 };
 return {station,routes,revision:origin+'/status/revision'};
}
const seconds=()=>Math.floor(Date.now()/1000);
const must=(b:unknown)=>{if(!b)throw Error('status_unavailable')};
const equal=(a:any,b:any)=>a&&b&&a.sequence===b.sequence&&a.inventoryDigest===b.inventoryDigest;
function config(env:Env){
 const {station,routes}=names(env);
 const p=JSON.parse(env.APPROVED_PUBLICATION);
 const pinned=accounts[station.type];
 must(/^eip155:[1-9]\d{0,15}:0x[a-f0-9]{40}$/.test(p.issuer)&&pinned!==undefined&&p.issuer===pinned&&
 p.keyId===station.publicationKeyId&&p.tokenList===routes.token&&
 p.publicKeyJwk.kty==='EC'&&p.publicKeyJwk.crv==='P-256'&&!('d' in p.publicKeyJwk));
 return p;
}
export async function publishSet(env:Env) {
 const pin=config(env);
 const {station,routes,revision}=names(env);
 must(/^[\w-]{43,128}$/.test(env.RELEASE_SECRET));
 // Anchor both keys before publication. The publisher may ask about their
 // liveness repeatedly during a single set. Reconfirm the signed canonical
 // state every time and independently resolve both keys again at release.
 const [window,view]=await Promise.all([env.SOURCE.openPublication(),
   env.FACETS.publicationView().catch(()=>null)]);
 must(window?.head?.issuer===pin.issuer&&typeof window.id==='string'&&window.head.freshUntilMs>Date.now());
 const guarded=async(action:string)=>{
  const {value}=await env.SOURCE.guardPublication(window.id,action);
  must(window.head.freshUntilMs>Date.now());
  if(action==='current')must(equal(value,window.head)&&value.count===window.head.count&&
    value.issuer===pin.issuer&&value.freshUntilMs===window.head.freshUntilMs);
  return value;
 };
 let finished=false;
 // One fixed word says where a round stopped. Never a value from the round.
 let at='view';
 try {
 const validView=(v:any)=>!!v?.point&&Number.isSafeInteger(v.freshUntil)&&seconds()<v.freshUntil&&
   Array.isArray(v.checked)&&v.checked.length===2&&v.checked.every((row:any)=>row.live===true);
 must(validView(view));
 const started=Date.now();
 let next={begin:true} as any;
 let head;
 for(let n=0;n<49;n++){
  at='deadline';
  must(Date.now()-started<30000);
  at='publisher_request';
  const res=await env.PRIVATE_PUBLISHER.fetch(new Request('http://127.0.0.1:'+station.publicationPort+'/v1/publish',{
    method:'POST',headers:{'content-type':'application/json','x-ap-authorization':'Bearer '+env.RELEASE_SECRET},
    body:JSON.stringify(next),redirect:'manual',signal:AbortSignal.timeout(8000)}));
  at='publisher_status_'+(res.status>=100&&res.status<600?res.status:0);
  must(res.status===200&&!res.redirected&&res.headers.get('content-type')==='application/json');
  const r=await res.json() as any;
  if (r.result) {
   at='result_window';
   const s=r.result;
   const now=seconds();
   must(head&&equal(s,head)&&head.freshUntilMs>Date.now()&&s.validFrom<=Date.now()&&Date.now()<s.validUntil);
   at='result_revision';
   const lists=Object.fromEntries(Object.entries(routes).map(([k,url])=>[k,{url,body:s.lists[url]}]));
   const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s.revision));
   must('sha256:'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')===s.revisionDigest);
   const body={issuer:pin.issuer,keyId:pin.keyId,publicKeyJwk:pin.publicKeyJwk,url:revision,
    nowSeconds:now,sequence:s.sequence,issuedAt:s.validFrom/1000,expiresAt:s.validUntil/1000,lists};
   must(await verifyStatusRevision(s.revision,body as any));
   at='result_finish';
   const [ok,finalView]=await Promise.all([env.SOURCE.finishPublication(window.id),env.FACETS.publicationView()]);
   must(ok===true&&validView(view)&&validView(finalView));
   must(view.checked.every((original:any)=>finalView.checked.some((current:any)=>current.keyId===original.keyId&&
     credentialDigestOf(current.facet)===credentialDigestOf(original.facet))));
   finished=true;
   must(Date.now()<head.freshUntilMs&&Date.now()<s.validUntil);
   return {head,s,body};
  }
  must(/^[\w-]{43}$/.test(r.id));
  let answer;
  at=['current','liveness','restore','authorizeRelease'].includes(r.method)?'answer_'+r.method:'answer_unknown';
  if(r.method==='current'){
   const h=await guarded('current');
   must(h&&h.issuer===pin.issuer&&Date.now()<h.freshUntilMs&&(!head||equal(h,head)&&head.count===h.count));
   head=h;answer=h;
  } else if (r.method==='liveness') {
   must(validView(view)&&await env.FACETS.samePublicationHead(view.point)===true&&validView(view));
   answer=view.checked;
  } else {
   must(head&&head.issuer===r.head.issuer&&head.count===r.head.count&&equal(head,r.head)&&Date.now()<r.head.freshUntilMs);
   if(r.method==='restore')answer=await guarded('restore');
   else if(r.method==='authorizeRelease')answer=equal(await guarded('current'),r.head);
   else throw Error('unknown_release_method');
  }
  next={id:r.id,answer};
 }
 at='too_many_steps';
 throw Error('unavailable');
 } finally {
  if(!finished){
   console.log(JSON.stringify({publication:station.object,stage:'round_stopped_at_'+at}));
   await env.SOURCE.closePublication(window.id).catch(()=>{});
  }
 }
}
// A published set is three signed lists and a signed revision. It is public
// and valid for the window its signer wrote into it, about five minutes.
// Signing a new set is a round of many steps to the private publisher and
// takes 6 to 30 seconds.
//
// One Durable Object holds the last verified set and is the only place a
// round starts. Readers never wait for a round while a valid set is held:
//  - A reader gets the held set while its signed window has a minute left.
//  - A caller that names a head the held set does not match (the inventory
//    changed: an enrollment, suspension or revocation) starts a round and
//    waits for it. Change is therefore published by the writer, at once.
//  - An alarm starts a new round every two minutes, so a valid set is
//    held at all times and no reader has to start one.
// A Worker reached through a service binding runs beside its caller, so
// memory in the Worker itself is one copy per caller. This object is one copy.
// Nothing private is kept: no secret, no window id and no slot projection.
// A round may fail. Two minutes leaves room for several retries inside the window.
const margin=60_000,refreshMs=120_000,retryMs=20_000;
type Set={head:any;s:any;body:any;at:number};
export class PublishedSet extends DurableObject<Env>{
 #kept?:Set;
 #loaded=false;
 #round?:Promise<Set>;
 #usable(wanted?:any){
  const k=this.#kept;
  if(!k||Date.now()>=k.s.validUntil-margin)return;
  if(wanted&&!(equal(wanted,k.head)&&wanted.issuer===k.head.issuer&&wanted.count===k.head.count))return;
  return k;
 }
 #publish(){
  if(!this.#round){
   const began=Date.now();
   const mine=publishSet(this.env).then(async set=>{
    const next={...set,at:Date.now()};
    // A round that lost a race to a newer sequence must not replace it.
    if(!this.#kept||next.s.sequence>=this.#kept.s.sequence)this.#kept=next;
    await this.ctx.storage.put('set',this.#kept).catch(()=>{});
    await this.ctx.storage.setAlarm(Date.now()+refreshMs);
    console.log(JSON.stringify({publication:names(this.env).station.object,stage:'published',ms:Date.now()-began}));
    return next;
   },async e=>{
    console.log(JSON.stringify({publication:names(this.env).station.object,stage:'round_failed',ms:Date.now()-began}));
    await this.ctx.storage.setAlarm(Date.now()+retryMs).catch(()=>{});
    throw e;
   });
   this.#round=mine;
   const clear=()=>{if(this.#round===mine)this.#round=undefined;};
   mine.then(clear,clear);
  }
  return this.#round;
 }
 async current(wanted?:any){
  if(!this.#loaded){this.#kept=await this.ctx.storage.get<Set>('set');this.#loaded=true;}
  if(await this.ctx.storage.getAlarm()===null)await this.ctx.storage.setAlarm(Date.now()+refreshMs);
  let hit=this.#usable(wanted);
  if(!hit){
   // A round already in flight may have started before the change this
   // caller names. Wait for it, then start one more if it does not match.
   await this.#publish().catch(()=>{});
   hit=this.#usable(wanted)??await this.#publish();
  }
  return {head:{...hit.head,freshUntilMs:Math.min(Date.now()+30_000,hit.s.validUntil)},s:hit.s,body:hit.body};
 }
 override async alarm(){
  if(!this.#loaded){this.#kept=await this.ctx.storage.get<Set>('set');this.#loaded=true;}
  await this.#publish().catch(()=>{});
 }
}
function currentSet(env:Env,wanted?:any):Promise<{head:any;s:any;body:any}> {
 return env.SET.get(env.SET.idFromName(names(env).station.object)).current(wanted);
}
export default class Publication extends WorkerEntrypoint<Env>{
 async current(wanted:any){
  try{
   const {s,head}=await currentSet(this.env,wanted);
   must(equal(wanted,head)&&wanted.issuer===head.issuer&&wanted.count===head.count);
   return {...head,freshUntilMs:Math.min(head.freshUntilMs,s.validUntil)};
  }catch{return null}
 }
 // The set that is live now, for a caller that must not wait on a new
 // publication (spec 463 §3.2). The caller compares issuer and sequence.
 async held(){
  try{
   const {s,head}=await currentSet(this.env);
   return {...head,freshUntilMs:Math.min(head.freshUntilMs,s.validUntil)};
  }catch{return null}
 }
 async serve(url:string){
  const {routes,revision}=names(this.env);
  if(url!==revision&&!Object.values(routes).includes(url))return null;
  try {
    const {s}=await currentSet(this.env);
    return url===revision?{body:s.revision,contentType:'application/ap-status-revision+jwt'}:
      {body:s.lists[url],contentType:url===routes.token?'application/statuslist+jwt':'application/vc+jwt'};
  } catch{return null}
 }
 override async fetch(){return new Response(null,{status:404})}
}
export class Heads extends WorkerEntrypoint<Env>{
 async current(type:string,pin:any){
  if(type!==names(this.env).station.type)return null;
  try {
   const p=config(this.env);
   must(p.issuer===pin.issuer&&p.keyId===pin.keyId&&pin.publicKeyJwk.x===p.publicKeyJwk.x&&
    pin.publicKeyJwk.y===p.publicKeyJwk.y&&p.tokenList===pin.tokenList);
   const {s,head}=await currentSet(this.env);
   return {issuer:p.issuer,sequence:s.sequence,revisionDigest:s.revisionDigest,checkedAt:seconds(),
    freshUntil:Math.floor(Math.min(s.validUntil,head.freshUntilMs)/1000)};
  }catch{return null}
 }
}
export class Publications extends WorkerEntrypoint<Env>{
 async read(type:string,sequence:number){
  const {station,routes}=names(this.env);
  must(type===station.type&&Number.isSafeInteger(sequence));
  const {s,body}=await currentSet(this.env);
  must(s.sequence===sequence);
  return {revision:s.revision,issuedAt:body.issuedAt,expiresAt:body.expiresAt,
    lists:Object.fromEntries(Object.entries(routes).map(([k,url])=>[k,s.lists[url]]))};
 }
}
export class Revisions extends WorkerEntrypoint<Env>{
 async verifyStatusRevision(token:string,expected:any){
  const p=config(this.env);
  const {revision}=names(this.env);
  if(expected.issuer!==p.issuer||expected.keyId!==p.keyId||expected.url!==revision)return false;
  return await verifyStatusRevision(token,{...expected,publicKeyJwk:p.publicKeyJwk,nowSeconds:seconds()});
 }
}
