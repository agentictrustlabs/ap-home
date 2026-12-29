// The status publisher of an issuer station (spec 462 §6, ap-federation spec
// 464 §4): the private channel, the station table and one whole private round
// trip for the naming station with real lists, a real signed revision and the
// real verifier. Local keys stand in for custody; the vault and the chain
// view are narrow doubles.
import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {LocalEs256Signer} from '@agenticprimitives/key-custody';
import {issueStatusRevision,verifyStatusRevision,verifyStatusListJwt} from '@agenticprimitives/verifiable-credentials';
import {computeFacetHash} from '@agenticprimitives/privacy-credentials';
import {estateIssuerFacet,facetAnchor,facetDigestOf,type EstateIssuerSuite,type EstateIssuerV1} from '@ap-home/shared/estate-issuer';
import {channel} from '../src/evidence/publication-channel.js';
import {createStatusPublisher,type CachedStatusList} from '../src/issuer-publish.js';
import {currentStatusSet} from '../src/issuer-status-set.js';
import {publicationStation,publicationStations} from '../src/issuer-publication-stations.js';
import Publication,{Heads,Publications,Revisions,publishSet} from '../src/issuer-publication-worker.js';

describe('private publication channel',()=>{
  it('answers once, in order, for the same release only',async()=>{
    const run=channel(async ask=>{
      const head=await ask('current');
      const state=await ask('restore',head);
      if(!await ask('authorizeRelease',head))throw Error();
      return state;
    });
    await expect(run({begin:true,head:{}})).rejects.toThrow();
    const first=await run({begin:true}) as {id:string;method:string};
    expect(first.method).toBe('current');
    const second=await run({id:first.id,answer:{sequence:1}}) as {id:string;head:unknown};
    expect(second.head).toEqual({sequence:1});
    await expect(run({id:first.id,answer:3})).rejects.toThrow();
    await expect(run({id:'untrusted',answer:4})).rejects.toThrow();
    const third=await run({id:second.id,answer:['slot']}) as {id:string};
    expect(await run({id:third.id,answer:true})).toEqual({result:['slot']});
  });
  it('returns no result after its window or a failed release',async()=>{
    let t=0;
    const run=channel(ask=>ask('current'),{now:()=>t,ttl:30});
    const first=await run({begin:true}) as {id:string};
    t=31;
    expect(await run({id:first.id,answer:'ignored'})).toEqual({error:true});
  });
});

describe('issuer stations',()=>{
  it('never share a port, an origin, a key id or an object',()=>{
    const rows=Object.values(publicationStations);
    const ports=rows.flatMap(r=>[r.authorityPort,r.publicationPort]);
    // 8791 estate evidence, 8794 custody transport and 8795 grant status run on the same host.
    expect(new Set([...ports,8791,8794,8795]).size).toBe(ports.length+3);
    for(const key of ['origin','jose','sdJwt','publicationKeyId','object','type'] as const)
      expect(new Set(rows.map(r=>r[key])).size).toBe(rows.length);
    for(const bad of [undefined,'','other','NAMES']) expect(()=>publicationStation(bad)).toThrow();
  });
});

// Each station publishes for its pinned issuer account only.
const AGENTS={email:'0xbbf267acf0c857ee97d60bc6ba1302d552626e0f',names:'0x9bb8f45b79e2c09800c7b400a2543e85cbda2d20'} as const;
const REGISTRY='0xe135d506b9a9b62e0b5d4f682212c7224aa6566f';
async function localKey(){
  const service=LocalEs256Signer.generate();
  const jwk=service.publicJwk();
  return {jwk,signer:{alg:'ES256' as const,sign:async(m:Uint8Array)=>service.sign(m),publicJwk:()=>({x:jwk.x,y:jwk.y})}};
}
async function setup(name:'names'|'email',AGENT:string=AGENTS[name]){
  const station=publicationStation(name);
  const keys={'es256-vc-jose':await localKey(),'es256-sd-jwt':await localKey()};
  const facets=[];
  for(const suite of ['es256-vc-jose','es256-sd-jwt'] as EstateIssuerSuite[]){
    const facet={...estateIssuerFacet({ homeOrigin: 'https://home.example', agent:AGENT,estate:'station',suite,publicKeyJwk:keys[suite].jwk,validFrom:'2026-12-21T00:00:00.000Z'}),
      keyId:suite==='es256-vc-jose'?station.jose:station.sdJwt};
    const facetHash=await computeFacetHash(facet);
    const anchor=facetAnchor({agent:AGENT,facetDigest:facetDigestOf(facetHash),chainId:3431798,attestationRegistry:REGISTRY});
    facets.push({suite,akcsKeyId:'akcs-'+suite,document:{facet,facetHash,signature:'0x01' as const},attestation:anchor.uid});
  }
  const issuer:EstateIssuerV1={type:'ap.estate-issuer.v1',statusMode:'vault',agent:AGENT,chainId:3431798,attestationRegistry:REGISTRY,facets};
  const account='eip155:3431798:'+AGENT;
  const made=await localKey();
  // The revision pin is a bare public key: no key id or use of its own.
  const revisionKey={...made,jwk:{kty:'EC' as const,crv:'P-256' as const,x:made.jwk.x,y:made.jwk.y}};
  const pin={issuer:account,keyId:station.publicationKeyId,publicKeyJwk:revisionKey.jwk,
    tokenList:station.origin+'/status/'+encodeURIComponent(station.sdJwt)+'/token/0'};
  const head={issuer:account,count:1,sequence:1,inventoryDigest:'0x'+'4'.repeat(64),freshUntilMs:Date.now()+30_000};
  const checked=facets.map(f=>({keyId:f.document.facet.keyId,facet:f.document.facet,live:true as const}));
  const entries=checked.map((r,i)=>({list:r.keyId,index:7+i,status:i===0?'suspended' as const:'valid' as const}));
  const memo=new Map<string,CachedStatusList>();
  const state={calls:0,urls:[] as string[],mode:'ok' as 'ok'|'withdrawn'|'moved',published:0,finished:0,closed:0,why:''};
  const run=channel(ask=>(async()=>{
    const cfg={homeOrigin:station.origin,issuer,liveness:()=>ask('liveness') as Promise<typeof checked>,now:Date.now,
      signerFor:async(f:{suite:EstateIssuerSuite})=>({signer:keys[f.suite].signer})};
    const source={current:()=>ask('current') as Promise<typeof head>,restore:(h:unknown)=>ask('restore',h) as Promise<typeof entries>};
    const statusRevision=createStatusPublisher(cfg,source,{
      authorize:h=>ask('authorizeRelease',h) as Promise<boolean>,
      issueRevision:request=>issueStatusRevision({...request,keyId:pin.keyId,signer:revisionKey.signer}),
      verifyRevision:(token,request)=>verifyStatusRevision(token,{...request,keyId:pin.keyId,publicKeyJwk:pin.publicKeyJwk,
        nowSeconds:Math.floor(Date.now()/1000)})});
    const s=await currentStatusSet({...cfg,statusSource:source,statusRevision,
      cache:{get:async k=>memo.get(k)??null,put:async(k,v)=>{state.published++;memo.set(k,v);}}});
    return {...s,revisionDigest:'sha256:'+createHash('sha256').update(s.revision).digest('hex')};
  })().catch((e:unknown)=>{state.why=String((e as Error).stack??e);throw e;}));
  const env={PUBLICATION_STATION:name,APPROVED_PUBLICATION:JSON.stringify(pin),RELEASE_SECRET:'a'.repeat(64),
    PRIVATE_PUBLISHER:{async fetch(req:Request){state.calls++;state.urls.push(req.url);return Response.json(await run(await req.json()));}},
    SOURCE:{openPublication:async()=>({id:'window',head}),
      guardPublication:async(_:string,kind:string)=>({value:kind==='restore'?entries:head}),
      finishPublication:async()=>{state.finished++;return state.mode!=='withdrawn';},
      closePublication:async()=>{state.closed++;}},
    FACETS:{publicationView:async()=>({checked,point:{},freshUntil:Math.floor(Date.now()/1000)+30}),
      samePublicationHead:async()=>state.mode!=='moved'}};
  return {station,env,pin,head,state,checked,facets};
}

describe('naming station publication',()=>{
  it('signs three lists and one revision through its own port, and the verifier accepts them',async()=>{
    const f=await setup('names');
    const set=await publishSet(f.env).catch(e=>{throw Error(f.state.why||String(e));});
    expect(new Set(f.state.urls)).toEqual(new Set(['http://127.0.0.1:8797/v1/publish']));
    expect(f.state.published).toBe(1);
    expect(f.state.finished).toBe(1);
    expect(set.s.sequence).toBe(1);
    const urls=Object.keys(set.s.lists);
    expect(urls).toHaveLength(3);
    for(const url of urls) expect(url.startsWith('https://names.agenticprimitives.net/status/issuer-key%3A')).toBe(true);
    expect(urls.filter(u=>u.includes('name-registered-v1'))).toHaveLength(3);
    // A stranger checks a list against the issuer's own facet, by its public address.
    const jose=f.facets.find(x=>x.suite==='es256-vc-jose')!.document.facet;
    const revocation=urls.find(u=>u.endsWith('/revocation/0'))!;
    const checked=await verifyStatusListJwt(set.s.lists[revocation],{facet:jose as never,
      kid:'did:web:names.agenticprimitives.net:a:'+AGENTS.names+'#'+jose.keyId,
      issuerDid:'did:web:names.agenticprimitives.net:a:'+AGENTS.names,listUrl:revocation});
    expect(checked.ok,JSON.stringify(checked)).toBe(true);
    // The revision is the one the pinned key signed for exactly these lists.
    expect(await verifyStatusRevision(set.s.revision,{...set.body,nowSeconds:Math.floor(Date.now()/1000)} as never)).toBe(true);
  });
  it('publishes nothing when the vault withdraws or the chain view moved',async()=>{
    for(const mode of ['withdrawn','moved'] as const){
      const f=await setup('names');
      f.state.mode=mode;
      await expect(publishSet(f.env)).rejects.toThrow('status_unavailable');
      expect(f.state.closed).toBe(1);
    }
  });
  it('refuses the other station\'s pin, an unknown station and a foreign issuer for the email station',async()=>{
    const f=await setup('names');
    await expect(publishSet({...f.env,PUBLICATION_STATION:'email'})).rejects.toThrow('status_unavailable');
    await expect(publishSet({...f.env,PUBLICATION_STATION:undefined})).rejects.toThrow('publication_station_invalid');
    // An issuer account that is not the station's pinned one is refused, for both stations.
    const foreign='0x964d26fb9bb5abac4350fdd138a47dcdf2ee657f';
    for(const name of ['email','names'] as const)
      await expect(publishSet((await setup(name,foreign)).env)).rejects.toThrow('status_unavailable');
    for(const C of [Publication,Heads,Publications,Revisions]) expect(typeof C).toBe('function');
  });
});
