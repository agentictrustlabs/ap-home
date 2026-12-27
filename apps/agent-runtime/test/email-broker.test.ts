import {DatabaseSync} from 'node:sqlite';
import {expect,it,vi} from 'vitest';
import {LocalEs256Signer} from '@agenticprimitives/key-custody';
import {credentialDigestOf as digest,issueVcJwt,bitstringStatusEntries} from '@agenticprimitives/verifiable-credentials';
import {sha256} from 'viem';
import {createEmailBroker} from '../src/evidence/email-broker.js';
import {caller,nameCaller,nameExchange,emailWorkload,pilotExchange,pinWorkloadOrigin,roles,workloadConfig} from '../src/evidence/email-workload.js';
import {evidenceLedger} from '../src/evidence/ledger.js';
import {callBroker} from '../src/evidence/email-transport.js';
import {fixture} from './email-holder-fixture.js';

vi.mock('../src/evidence/managed-es256.js',()=>({createManagedEs256:()=>({
  kid:'synthetic',sign:async()=>new Uint8Array(64),
})}));
const uuid=()=>crypto.randomUUID();
const encode=(v:object)=>Buffer.from(JSON.stringify(v)).toString('base64url');
const parse=(jwt:string)=>JSON.parse(Buffer.from(jwt.split('.')[1]!,'base64url').toString());
const point=(signer=LocalEs256Signer.generate())=>{
  const {x,y}=signer.publicJwk();
  return {x:x!,y:y!,kty:'EC' as const,crv:'P-256' as const};
};
async function setup(){
  const {now,site,pins:holder,request}=await fixture();
  const receiptSigner=LocalEs256Signer.generate();
  const did='did:web:'+new URL(holder.venue).hostname+':a:'+site.emailIssuer;
  const profile={account:holder.issuer,did,typeId:holder.venue+'/credentials/EmailVerified/1',
    keyId:'issuer-key:vc-jose:email-verified-v1' as const,publicKeyJwk:point(),context:{mailboxVerified:holder.venue+'/mailboxVerified'},
    rootDigest:digest({root:1}),frameworkDigest:digest({framework:2}),
    pins:{definitionDigest:digest({definition:1}),policyDigest:digest({policy:2})},lifetimeSeconds:86400,
    revocationList:holder.venue+'/revocation',suspensionList:holder.venue+'/suspension',tokenList:'token'};
  const pins={baseUrl:'https://akcs.example.invalid',site,profile,holder,receipt:{did,kid:did+'#receipt',publicKeyJwk:point(receiptSigner)},
    holderKeyId:uuid(),credentialKeyId:uuid(),receiptKeyId:uuid(),vaultKeyId:uuid(),
    evidence:{issuer:'https://authority.example.invalid',audience:'evidence',managed:{clientId:uuid(),keyUrl:'fake',publicKeyJwk:point()}}};
  const db=new DatabaseSync(':memory:');
  const {consume}=evidenceLedger(db,true);
  const workload=vi.fn(async role=>({token:'synthetic-'+role,expiresAt:now()+30000}));
  const wire=vi.fn();
  const broker=createEmailBroker(pins,{now,consume,workload,fetch:wire});
  return {broker,db,pins,request,at:now(),workload,receiptSigner,wire};
}
it('keeps VPC calls private on error or misconfiguration',async()=>{
  const send=vi.fn();
  const env={BROKER_CALLER:'b'.repeat(43),BROKER_VPC:{fetch:vi.fn(async(req:Request)=>{
    expect(req.url).toBe('http://127.0.0.1:8792/v1/email-authority/vault');
    expect(req.headers.get('x-ap-authorization')).toBe('Bearer '+env.BROKER_CALLER);
    expect(req.headers.has('cf-access-client-id')).toBe(false);
    expect(req.redirect).toBe('manual');
    return Response.json({ok:true});
  })}};
  expect(await callBroker(env,'vault',{},send)).toEqual({ok:true});
  env.BROKER_VPC.fetch.mockRejectedValueOnce(Error('unreachable')).mockResolvedValueOnce(new Response(null,{status:302}));
  for(const e of [env,env,{...env,BROKER_ORIGIN:'https://example.invalid'}, {BROKER_CALLER:env.BROKER_CALLER}])
    await expect(callBroker(e,'vault',{},send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
it('confines the vault to one exact wrapping key and two operations',async()=>{
  const {broker,workload,db,pins,at}=await setup();
  const access={baseUrl:pins.baseUrl,keyId:pins.vaultKeyId,purpose:'vault-kek:'+pins.site.emailIssuer,
    tenantId:'commons-email-vault-v1',operation:'data-key-generate'};
  const run=(patch:object)=>broker('vault',{operation:'workload',access:{...access,...patch}},at+60000);
  for(const patch of [{keyId:uuid()},{tenantId:'other'},{purpose:'other'},{operation:'sign'},{issuer:pins.profile.account}])
    await expect(run(patch)).rejects.toThrow();
  expect(workload).not.toHaveBeenCalled();
  for(const operation of ['data-key-generate','data-key-unwrap'])
    expect(await run({operation})).toMatchObject({...access,operation,token:'synthetic-data'});
  db.close();
});
it('binds holder authorizations to the active request and consumes each nonce once',async()=>{
  const {broker,db,pins,at,request}=await setup();
  const decision={proofDigest:digest(request),validUntil:request.expiresAt};
  const release={request,issuedAt:Math.floor(at/1000),proofDigest:decision.proofDigest};
  const cmd={operation:'holder',release,decision};
  await expect(broker('issuer',cmd,at+60000)).rejects.toThrow();
  await expect(broker('holder',{...cmd,decision:{...decision,proofDigest:digest({other:true})}},at+60000)).rejects.toThrow();
  const out=await broker('holder',cmd,at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({sub:request.binding.subject,venue:pins.holder.venue,
    digest:out.inputDigest,predicate_digest:decision.proofDigest});
  await expect(broker('holder',cmd,at+60000)).rejects.toThrow();
  db.close();
});
it('reconstructs the exact VC-JWT and receipt and refuses changed observations',async()=>{
  const {broker,db,pins,at,request,wire,receiptSigner}=await setup();
  const {profile:p,site}=pins, start=Math.floor(at/1000);
  const {subject,request:ref,holder,mailboxVersion,origin,estate,audience,validUntil}=request.binding;
  const observation={operationId:'b'.repeat(48),issuer:site.emailIssuer,purpose:'email.connect',
    request:ref,holder,mailboxVersion,origin,estate,audience,verifiedAt:at,expiresAt:at+300000};
  const grant={decision:'match',checkedAt:start,freshUntil:start+30,leafDigest:digest({leaf:2}),
    path:[{subject,role:'accreditor'},{subject:p.account,role:'issuer'}]};
  const r={type:'EmailVerified',issuer:p.account,profileDigest:digest(p),grant,
    requestDigest:digest(request.binding),observation,observedAt:at,evidenceDigest:digest(observation),
    operationId:observation.operationId,slots:{bitstring:1,token:0},offerRef:'e'+uuid().slice(1),receiptRef:uuid()};
  const decision={reservationDigest:digest(r),subject,validUntil,grantDigest:grant.leafDigest,freshUntil:at+30000};
  const doc={'@context':['https://www.w3.org/ns/credentials/v2',p.context],id:'urn:uuid:'+r.offerRef,
    type:['VerifiableCredential',p.typeId],issuer:p.did,holder:subject,validFrom:new Date(start*1000).toISOString(),
    validUntil:new Date((start+p.lifetimeSeconds)*1000).toISOString(),credentialSubject:{mailboxVerified:true},
    credentialProfile:p.pins,credentialStatus:bitstringStatusEntries({index:1,revocationList:p.revocationList,suspensionList:p.suspensionList})};
  let claims;
  await expect(issueVcJwt(doc,{facet:{subjectAgent:site.emailIssuer,keyId:p.keyId,suite:'es256-vc-jose',
    publicKeyJwk:p.publicKeyJwk,credentialTypes:[p.typeId]},signer:{alg:'ES256',sign:vi.fn()},
    evidence:async c=>{claims=c;throw Error('prepared');}})).rejects.toThrow('prepared');
  const cmd={operation:'issue',reservation:r,claims,decision};
  for(const change of [{claims:{...claims,digest:digest({other:true})}},{reservation:{...r,grant:{...grant,leafDigest:p.rootDigest}}},
    {decision:{...decision,freshUntil:at}},{decision:{...decision,subject:p.account}}])
    await expect(broker('issuer',{...cmd,...change},at+60000)).rejects.toThrow();
  const out=await broker('issuer',cmd,at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({issuer_key_id:p.keyId,digest:claims.digest,credential_type:p.typeId});
  const receipt={header:{alg:'ES256',typ:'ap-email-connection+jwt',kid:pins.receipt.kid},
    payload:{iss:p.did,sub:holder,aud:audience,jti:r.receiptRef,purpose:'email.connect',request:ref,estate,origin,
      mailboxVersion,challenge:r.operationId,offerRef:r.offerRef,iat:start,exp:start+300}};
  const msg=encode(receipt.header)+'.'+encode(receipt.payload);
  wire.mockImplementation(async(url,init)=>{
    const meta={protectionLevel:'CVM_WRAPPED',publicKeyJwk:{...pins.receipt.publicKeyJwk,kid:pins.receiptKeyId}};
    if(url.endsWith('/public-key'))return Response.json(meta);
    const data=JSON.parse(new TextDecoder().decode(init.body));
    const bytes=new TextEncoder().encode(msg);
    expect(parse(data.authority.evidenceToken)).toMatchObject({venue:origin,digest:sha256(bytes)});
    return Response.json({...meta,signatureEncoding:'RS_64',signature:'0x'+Buffer.from(await receiptSigner.sign(bytes)).toString('hex')});
  });
  const sign=(value:object)=>broker('issuer',{operation:'receipt',reservation:r,decision,receipt:value},at+60000);
  await expect(sign({...receipt,payload:{...receipt.payload,request:uuid()}})).rejects.toThrow();
  expect((await sign(receipt)).receipt.startsWith(msg+'.')).toBe(true);
  await expect(sign(receipt)).rejects.toThrow();
  db.close();
});
it('verifies the pilot signature, issuer and lifetime for every workload',async()=>{
  const pair=await crypto.subtle.generateKey('Ed25519',false,['sign','verify']);
  const {x}=await crypto.subtle.exportKey('jwk',pair.publicKey);
  const config={mode:'pilot' as const,issuer:'https://ap1-email-workloads.faithnet.internal' as const,audience:'ap1-email-workloads' as const,
    kid:'akcs-pilot-1' as const,publicKeyJwk:{kty:'OKP' as const,crv:'Ed25519' as const,x:x!}};
  pinWorkloadOrigin('https://email-kms.agenticprimitives.net',config);
  for(const base of ['https://kms.faithnet.io','https://other.invalid'])
    expect(()=>pinWorkloadOrigin(base,config)).toThrow();
  for(const change of [{issuer:'https://akcs-pilot.faithnet.internal'},{audience:'akcs-pilot'},{kid:'other'}])
    expect(workloadConfig.safeParse({...config,...change}).success).toBe(false);
  const now=Math.floor(Date.now()/1000);
  const exchange=(patch:object={})=>pilotExchange('a'.repeat(43),async (url,opts)=>{
    expect(url).toBe('https://10.60.1.5:9447/v1/email-workload');
    expect(opts.redirect).toBe('error');
    const {subject}=JSON.parse(opts.body as string);
    const input=encode({alg:'EdDSA',kid:config.kid})+'.'+encode({iss:config.issuer,aud:config.audience,
      sub:subject,iat:now,exp:now+30,nbf:now-5,...patch});
    const sig=await crypto.subtle.sign('Ed25519',pair.privateKey,new TextEncoder().encode(input));
    return Response.json({token:input+'.'+Buffer.from(sig).toString('base64url')});
  });
  const issue=(patch?:object)=>emailWorkload(config,exchange(patch),()=>now*1000);
  for(const role of roles)expect(parse((await issue()(role)).token).sub).toBe(caller(role));
  // The minter's clock may be up to two seconds ahead of this one or behind it.
  for(const iat of [now+1,now+2,now-2])expect(parse((await issue({iat,exp:iat+30})('vc')).token).iat).toBe(iat);
  for(const patch of [{sub:caller('data')},{iss:'other'},{iat:now+3,exp:now+33},{iat:now-3,exp:now+27},{exp:now+31},{aud:'other'}])
    await expect(issue(patch)('vc')).rejects.toThrow();
  // The naming station asks its own exchange, and only for its own callers.
  const asked:string[]=[];
  const naming=pilotExchange('a'.repeat(43),async url=>{asked.push(String(url));return Response.json({token:'t'.repeat(40)});},nameCaller,nameExchange);
  expect(await naming({role:'vc',subject:nameCaller('vc'),ttlSeconds:30})).toBe('t'.repeat(40));
  expect(asked).toEqual(['https://10.60.1.5:9449/v1/names-workload']);
  await expect(naming({role:'vc',subject:caller('vc'),ttlSeconds:30})).rejects.toThrow();
  expect(()=>pilotExchange('a'.repeat(43),fetch,nameCaller)).toThrow();
  expect(()=>pilotExchange('a'.repeat(43),fetch,caller,nameExchange)).toThrow();
});

import {privateEmailCustody} from '../src/evidence/email-private-custody.js';
it('routes the dedicated custody origin through the exact private endpoint',async()=>{
  const send=vi.fn(async()=>Response.json({}));
  const transport=privateEmailCustody(send);
  const base='https://email-kms.agenticprimitives.net';
  const path='/v1/keys/'+uuid()+'/sign';
  const init={method:'POST',redirect:'manual' as const,headers:{authorization:'Bearer fake','x-akcs-tenant-id':'test',
    'x-akcs-body-sha256':'fake'},body:'{}'};
  await transport(base+path,init);
  expect(send).toHaveBeenCalledWith('https://10.60.1.5:9443'+path,init);
  for(const url of [base+'.evil.invalid'+path,base+path+'?foo',base+'/v1/admin',base+'/../'+path])
    await expect(transport(url,init)).rejects.toThrow();
  await expect(transport(base+path,{...init,redirect:'follow'})).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
