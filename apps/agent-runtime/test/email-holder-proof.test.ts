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
