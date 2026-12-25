// The custody-side status publisher of one issuer station. It builds the three
// status lists and their signed revision from the vault's own answers and
// signs under custody. Every port is fixed locally: the station is the
// operator's `PUBLICATION_STATION`, and the pins are that station's own
// policy directory. The email and naming stations are separate processes
// with separate directories, ledgers, ports, callers and custody tenants.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createAkcsEs256Signer} from '@agenticprimitives/key-custody';
import {issueStatusRevision,verifyStatusRevision} from '@agenticprimitives/verifiable-credentials';
import type {EstateIssuerV1,FacetLiveness} from '@ap-home/shared/estate-issuer';
import {createCustodiedPublication,type CustodiedPublication,type PublicationCore} from '../issuer-publication-custody.js';
import {currentStatusSet,type IssuerStatusSource,type VerifiedStatusHead} from '../issuer-status-set.js';
import type {CachedStatusList} from '../issuer-publish.js';
import {publicationStation,type StationName} from '../issuer-publication-stations.js';
import {caller,defaultTenant,emailWorkload,nameCaller,nameExchange,emailExchange,nameTenant,pilotExchange,type Role} from './email-workload.js';
import {privateEmailCustody} from './email-private-custody.js';
import {channel,publicationListener,type Ask} from './publication-channel.js';

const name=process.env.PUBLICATION_STATION as StationName;
const station=publicationStation(name);
const names=name==='names';
const folder=names?'/etc/ap-names/':'/etc/ap-email/';
const ledger=names?'/var/lib/ap-names/publication.sqlite':'/var/lib/ap-email/publication.sqlite';
const callerOf=names?nameCaller:caller;
const tenantId=(names?nameTenant:defaultTenant)('publication');

const conf=JSON.parse(readFileSync(folder+'publication.json','utf8')) as {
  issuer:EstateIssuerV1;approval:CustodiedPublication['approval'];keyId:string;publicationKeyId:string;
  publicKeyJwk:CustodiedPublication['publicKeyJwk'];workload:Parameters<typeof emailWorkload>[0];callerHash:string;
};
const {issuer,approval,keyId,publicationKeyId,publicKeyJwk,workload,callerHash}=conf;
// The directory must be this station's. A file copied from the other one is refused.
if(publicationKeyId!==station.publicationKeyId||
   !issuer.facets.every(f=>[station.jose,station.sdJwt].includes(f.document.facet.keyId)))
  throw Error('publication_station_mismatch');
const lease=emailWorkload(workload,pilotExchange(readFileSync(folder+'exchange.token','utf8').trim(),fetch,callerOf,names?nameExchange:emailExchange),Date.now,callerOf);
const access=(role:Role)=>({baseUrl:'https://email-kms.agenticprimitives.net',tenantId,
  tokenProvider:async()=>(await lease(role)).token,acceptedProtectionLevels:['CVM_WRAPPED' as const],
  maxRetries:0,timeoutMs:7000,fetch:privateEmailCustody()});
const store=new DatabaseSync(ledger);
store.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS published (account TEXT PRIMARY KEY, snapshot TEXT NOT NULL, sequence INTEGER NOT NULL, updated INTEGER NOT NULL) STRICT');
const cache={
  async get(account:string){
    const row=store.prepare('SELECT snapshot FROM published WHERE account=?').get(account) as {snapshot:string}|undefined;
    return row?JSON.parse(row.snapshot) as CachedStatusList:null;
  },
  async put(account:string,set:CachedStatusList){
    const {sequence}=JSON.parse(set.body) as {sequence:number};
    // An older or equal set never replaces a newer one.
    const result=store.prepare('INSERT INTO published VALUES(?,?,?,?) ON CONFLICT(account) DO UPDATE SET snapshot=excluded.snapshot, sequence=excluded.sequence, updated=excluded.updated WHERE published.sequence<excluded.sequence OR (published.sequence=excluded.sequence AND published.updated<excluded.updated)')
      .run(account,JSON.stringify(set),sequence,Date.now());
    if(!result.changes)throw Error('not_current');
  },
};
const core={createAkcsEs256Signer,issueStatusRevision,verifyStatusRevision} as unknown as PublicationCore;
// One line for the operator when a round fails: the last question asked and a
// fixed word or status code. Never a head, a token, a list or a key reference.
const reason=(e:unknown)=>{
  const {message,status,code,name:kind}=(e??{}) as {message?:unknown;status?:unknown;code?:unknown;name?:unknown};
  // Long runs (keys, digests, tokens) are cut out; the sentence that remains is the refusal.
  const word=(v:unknown)=>typeof v==='string'?v.replace(/[A-Za-z0-9_+\/=-]{24,}/g,'[cut]').replace(/[^\x20-\x7e]/g,' ').slice(0,200):undefined;
  return {kind:word(kind),message:word(message),code:word(code)??(Number.isSafeInteger(code)?code:undefined),status:Number.isSafeInteger(status)?status:undefined};
};
const serve=channel(async(asked:Ask)=>{
  let last='begin';
  const ask:Ask=(method,head)=>{last=method;return asked(method,head);};
  try{
  const publisher={homeOrigin:station.origin,issuer,liveness:()=>ask('liveness') as Promise<FacetLiveness[]>,now:Date.now};
  const source:IssuerStatusSource={current:()=>ask('current') as Promise<VerifiedStatusHead|null>,
    restore:head=>ask('restore',head) as ReturnType<IssuerStatusSource['restore']>};
  const statusRevision=createCustodiedPublication({approval,keyId,publicationKeyId,publicKeyJwk,core,
    lists:access('bitstring'),tokenLists:access('token'),revisions:access('publication'),publisher,source,
    authorizeRelease:head=>ask('authorizeRelease',head) as Promise<boolean>});
  const set=await currentStatusSet({...publisher,statusSource:source,statusRevision,cache,
    signerFor:()=>{throw Error('release_only');}});
  const {sequence,inventoryDigest,revision,lists,validFrom,validUntil}=set;
  return {sequence,inventoryDigest,revision,lists,validFrom,validUntil,
    revisionDigest:'sha256:'+createHash('sha256').update(revision).digest('hex')};
  }catch(e){
    console.error(JSON.stringify({publication:name,stage:'round_failed',after:last,...reason(e)}));
    throw e;
  }
});
if(!process.argv.includes('--check'))publicationListener(serve,callerHash).listen(station.publicationPort,'127.0.0.1');
