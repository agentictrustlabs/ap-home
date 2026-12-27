import {expect,it} from 'vitest';
import {signEmailProof,verifyEmailProof} from '../src/email-holder-proof.js';
import {fixture} from './email-holder-fixture.js';

it('checks consent, independent custody and the exact signed request',async()=>{
  const {env,state,request,now}=await fixture();
  const proof=await signEmailProof(env,request,now);
  const verifier={HOLDER_SITE:env.HOLDER_SITE,HOLDER_KEY:env.HOLDER_KEY};
  expect(await verifyEmailProof(verifier,proof,request,now)).toBe(true);
  expect(await verifyEmailProof(verifier,proof,{...request,nonce:crypto.randomUUID()},now)).toBe(false);
  expect(await verifyEmailProof(verifier,proof.slice(0,-10)+'AAAAAAAAAA',request,now)).toBe(false);
  await expect(signEmailProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
  expect(state.count).toBe(1);
  state.at=request.expiresAt;
  expect(await verifyEmailProof(verifier,proof,request,now)).toBe(false);
});
it('refuses undelegated signing, token drift, wrong evidence, redirects and extra fields',async()=>{
  for(const fail of ['access','token','evidence','redirect','address','intent','key','action']){
    const {env,state,request,now,pins}=await fixture();
    if(fail==='access')state.granted=false;
    if(fail==='token')state.token=false;
    if(fail==='evidence')state.evidence=false;
    if(fail==='redirect')state.redirect=true;
    if(fail==='address')Object.assign(request.binding,{address:'one@example.invalid'});
    if(fail==='intent')request.authorization.intentDigest=request.authorization.consentDigest;
    if(fail==='key')env.HOLDER_KEY=JSON.stringify({...pins,publicKeyJwk:{...pins.publicKeyJwk,d:'refused'}});
    if(fail==='action')request.action.operation='offer';
    await expect(signEmailProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(state.count).toBe(0);
  }
});
it('opens the key service beside the approval, with one token, and asks for no evidence before the approval (spec 466 L34)',async()=>{
  for(const grant of [true,false]){
    const {env,state,request,now}=await fixture();
    const seen:string[]=[];
    const {authorizeSigning}=env.HOLDER_APPROVAL,{workload,evidence}=env.HOLDER_AUTHORITY,{fetch}=env.AKCS;
    env.HOLDER_APPROVAL.authorizeSigning=async p=>{await new Promise(r=>setTimeout(r,40));seen.push('approval');state.granted=grant;return authorizeSigning(p);};
    env.HOLDER_AUTHORITY.workload=async i=>{seen.push('token');return workload(i);};
    env.HOLDER_AUTHORITY.evidence=async i=>{seen.push('evidence');return evidence(i);};
    env.AKCS.fetch=async r=>{seen.push(new URL(r.url).pathname.split('/').pop()!);return fetch(r);};
    if(grant)await signEmailProof(env,request,now);
    else await expect(signEmailProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(seen).toEqual(['token','public-key','approval',...(grant?['evidence','sign']:[])]);
    expect(state.count).toBe(grant?1:0);
  }
});

it('asks for the evidence once approved, while the key is still being opened, and never signs with a key that is not the pinned one (spec 466 L50)',async()=>{
  for(const pinned of [true,false]){
    const {env,state,request,now}=await fixture();
    const seen:string[]=[];
    const {evidence}=env.HOLDER_AUTHORITY,{fetch}=env.AKCS;
    env.HOLDER_AUTHORITY.evidence=async i=>{seen.push('evidence');return evidence(i);};
    env.AKCS.fetch=async r=>{
      const what=new URL(r.url).pathname.split('/').pop()!;
      if(what==='public-key'){
        await new Promise(done=>setTimeout(done,40));
        seen.push(what);
        const answer=await (await fetch(r)).json() as {publicKeyJwk:{x:string}};
        if(!pinned)answer.publicKeyJwk.x=Buffer.alloc(32,7).toString('base64url');
        return Response.json(answer);
      }
      seen.push(what);
      return fetch(r);
    };
    if(pinned)await signEmailProof(env,request,now);
    else await expect(signEmailProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(seen).toEqual(['evidence','public-key',...(pinned?['sign']:[])]);
    expect(state.count).toBe(pinned?1:0);
  }
});
