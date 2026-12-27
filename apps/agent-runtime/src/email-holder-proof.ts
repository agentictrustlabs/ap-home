// The only signing input is rebuilt from an authorized operation. No caller
// chooses a message, key, digest, endpoint or signing purpose.
import { createAkcsEs256Signer } from '@agenticprimitives/key-custody';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { jcsCanonicalize } from '@agenticprimitives/types';
import type { HolderProofRequest } from './federated-holder.js';

export interface HolderKey {
  issuer:string; venue:string; kid:string;
  publicKeyJwk:{kty:'EC';crv:'P-256';x:string;y:string};
}
interface HolderSite {origin:string;estate:string;chainId:number;audience:string;emailIssuer:string}
interface Access {baseUrl:string;tenantId:string;keyId:string}
interface Release {request:HolderProofRequest;issuedAt:number;proofDigest:string}
export interface SigningEnv {
  HOLDER_SITE:string; HOLDER_KEY:string; HOLDER_AKCS:string;
  HOLDER_APPROVAL:{
    authorizeSigning(request:HolderProofRequest):Promise<{proofDigest:string;validUntil:number}|null>;
  };
  HOLDER_AUTHORITY:{
    workload(input:Access & {purpose:'ES256_SHA256'}):Promise<Access & {
      purpose:'ES256_SHA256';token:string;expiresAt:number;
    }>;
    evidence(input:Release):Promise<{evidenceToken:string;audience:string;expiresAt:number;inputDigest:string}>;
  };
  AKCS:{fetch(req:Request):Promise<Response>};
}
const exact=(v:object,keys:string)=>v&&Object.keys(v).sort().join(' ')===keys;
const addr=(v:string)=>typeof v==='string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);
const hash=(v:string)=>typeof v==='string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const opaque=(v:unknown)=>typeof v==='string' && /^[\w-]{22,128}$/.test(v);
const id=(v:string)=>typeof v==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(v);
const number=(v:number)=>Number.isSafeInteger(v)&&v>0;
const enc=(v:object)=>Buffer.from(jcsCanonicalize(v)).toString('base64url');
function check(ok:unknown):asserts ok {if(!ok) throw Error('holder_proof_unavailable');}

export function holderSigningInput(site:HolderSite,key:HolderKey,r:HolderProofRequest,iat:number,now:number) {
  const {issuer,kid,publicKeyJwk:k}=key;
  const {subject,estate,audience,origin,validUntil}=r.binding;
  check(exact(site,'audience chainId emailIssuer estate origin')&&number(site.chainId)&&
    site.estate===estate&&/^[a-z][a-z0-9-]{1,62}$/.test(estate)&&origin===site.origin&&
    origin.startsWith('https://')&&new URL(origin).origin===origin&&addr(audience)&&site.audience===audience&&
    addr(site.emailIssuer)&&site.emailIssuer!==audience&&id(kid)&&
    exact(key,'issuer kid publicKeyJwk venue')&&key.venue.startsWith('https://')&&new URL(key.venue).origin===key.venue&&key.venue!==origin&&/^eip155:[1-9][0-9]*:0x[0-9a-f]{40}$/.test(issuer)&&
    issuer.split(':')[2]===site.emailIssuer&&exact(k,'crv kty x y')&&k.crv==='P-256'&&k.kty==='EC'&&
    [k.x,k.y].every(x=>typeof x==='string'&&/^[\w-]{43}$/.test(x)&&Buffer.from(x,'base64url').toString('base64url')===x));
  check(exact(r,'action authorization binding expiresAt nonce')&&
    exact(r.binding,'audience estate holder mailboxVersion origin request subject validUntil')&&'mailboxVersion' in r.binding&&
    subject.startsWith('eip155:'+site.chainId+':')&&subject.split(':').length===3&&addr(subject.split(':')[2]!)&&
    number(iat)&&number(now)&&iat*1000<=now&&number(r.expiresAt)&&r.expiresAt>now&&
    r.expiresAt-iat*1000<31000&&r.expiresAt<=now+30000&&number(validUntil)&&
    validUntil>=r.expiresAt&&validUntil<=now+3600000&&opaque(r.nonce));
  const {holder,request,mailboxVersion}=r.binding;
  const refs=[holder,request,mailboxVersion];
  check(refs.every(opaque)&&new Set(refs).size===3);
  const {action,authorization:a}=r;
  const {operation}=action;
  check(action.purpose==='email.connect'&&action.issuer===site.emailIssuer&&(
    (operation==='send'&&exact(action,'issuer operation purpose'))||
    ((operation==='confirm'||operation==='resume')&&exact(action,'challenge issuer operation purpose')&&opaque(action.challenge))||
    ((operation==='receipt'||operation==='offer')&&exact(action,'issuer operation purpose reference')&&opaque(action.reference))));
  const intent={operation:'proof',scope:{subject,estate,origin,audience},connection:{holder,request,mailboxVersion},action};
  check(exact(a,'consentDigest decision delegationDigest intentDigest validUntil')&&a.decision==='match'&&
    hash(a.consentDigest)&&hash(a.delegationDigest)&&a.intentDigest===digest(intent)&&
    number(a.validUntil)&&a.validUntil>=r.expiresAt);
  return enc({alg:'ES256',kid,typ:'ap-email-holder+jwt'})+'.'+enc({
    request:r,iss:origin,sub:subject,aud:issuer,iat,exp:Math.ceil(r.expiresAt/1000),jti:r.nonce,
  });
}

export async function verifyEmailProof(env:Pick<SigningEnv,'HOLDER_KEY'|'HOLDER_SITE'>,proof:string,r:HolderProofRequest,now=Date.now) {
  try {
    check(typeof proof==='string'&&proof.length<=16384&&/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(proof));
    const [,payload,signature]=proof.split('.');
    const {iat}=JSON.parse(Buffer.from(payload!,'base64url').toString('utf8'));
    const key:HolderKey=JSON.parse(env.HOLDER_KEY);
    const input=holderSigningInput(JSON.parse(env.HOLDER_SITE),key,r,iat,now());
    const bytes=Buffer.from(signature!,'base64url');
    check(proof===input+'.'+bytes.toString('base64url'));
    const jwk=await crypto.subtle.importKey('jwk',key.publicKeyJwk,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
    return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},jwk,Uint8Array.from(bytes),new TextEncoder().encode(input))&&
      r.expiresAt>now();
  }catch{return false;}
}

export function signEmailProof(env:SigningEnv,request:HolderProofRequest,now=Date.now) {
  return signHolderProof(env,request,now,holderSigningInput,verifyEmailProof);
}

/** One custody ceremony for every holder proof. The caller supplies only how
 * the signing input is rebuilt and how the finished proof is checked. */
export async function signHolderProof<Site>(env:SigningEnv,request:HolderProofRequest,now:()=>number,
  build:(site:Site,key:HolderKey,r:HolderProofRequest,iat:number,now:number)=>string,
  verify:(env:Pick<SigningEnv,'HOLDER_KEY'|'HOLDER_SITE'>,proof:string,r:HolderProofRequest,now:()=>number)=>Promise<boolean>) {
  try {
    const r=structuredClone(request);
    const pins:HolderKey=JSON.parse(env.HOLDER_KEY);
    const site:Site=JSON.parse(env.HOLDER_SITE);
    const access:Access=JSON.parse(env.HOLDER_AKCS);
    check(exact(access,'baseUrl keyId tenantId')&&access.baseUrl.startsWith('https://')&&
      new URL(access.baseUrl).origin===access.baseUrl&&id(access.keyId)&&id(access.tenantId));
    const issuedAt=Math.floor(now()/1000);
    const input=build(site,pins,r,issuedAt,now());
    const proofDigest=digest(r);
    const purpose='ES256_SHA256';
    // Spec 466 L34. The key service's access token and the key's public half do
    // not depend on the approval, so they are asked for beside it. Neither can
    // sign: the key signs only under evidence, and evidence is asked for after
    // the approval. One token serves the two calls, and is judged at each.
    let held:Awaited<ReturnType<SigningEnv['HOLDER_AUTHORITY']['workload']>>|undefined;
    const good=(w:NonNullable<typeof held>)=>{
      const at=now();
      return w.purpose===purpose&&w.baseUrl===access.baseUrl&&w.tenantId===access.tenantId&&w.keyId===access.keyId&&
        number(w.expiresAt)&&w.expiresAt>at&&w.expiresAt<=at+60000&&at<r.expiresAt&&
        typeof w.token==='string'&&w.token.length>0&&!/\s/.test(w.token);
    };
    let asked:ReturnType<SigningEnv['HOLDER_AUTHORITY']['evidence']>|undefined;
    const opening=createAkcsEs256Signer({
      baseUrl:access.baseUrl,tenantId:access.tenantId,
      fetch:(url,init)=>env.AKCS.fetch(new Request(url,init)),
      tokenProvider:async()=>{
        if(!held||!good(held)||held.expiresAt<=now()+5000)held=await env.HOLDER_AUTHORITY.workload({...access,purpose});
        check(good(held));
        return held.token;
      },
    },{keyId:access.keyId,signingPurpose:purpose,evidence:async({digest:hashBytes})=>{
      check(asked);
      const e=await asked;
      check(e.audience===pins.venue&&e.inputDigest==='0x'+Buffer.from(hashBytes).toString('hex')&&
        number(e.expiresAt)&&e.expiresAt<=r.expiresAt&&e.expiresAt>now()&&typeof e.evidenceToken==='string'&&
        e.evidenceToken.length>0&&!/\s/.test(e.evidenceToken));
      return {audience:e.audience,evidenceToken:e.evidenceToken};
    }});
    opening.catch(()=>undefined); // judged below
    const approval=await env.HOLDER_APPROVAL.authorizeSigning(structuredClone(r));
    check(approval&&approval.proofDigest===proofDigest&&approval.validUntil===r.expiresAt&&now()<r.expiresAt);
    // Spec 466 L50. Evidence is about this approved request alone, so it is asked
    // for now and not after the key has been opened. It is used once, below, and
    // only if the key is the pinned one and the bytes to sign are the ones it names.
    asked=env.HOLDER_AUTHORITY.evidence({request:structuredClone(r),issuedAt,proofDigest});
    asked.catch(()=>undefined); // judged when the key signs
    const signer=await opening;
    const jwk=signer.publicJwk();
    check(jwk.x===pins.publicKeyJwk.x&&jwk.y===pins.publicKeyJwk.y&&now()<r.expiresAt);
    const sig=await signer.sign(new TextEncoder().encode(input));
    const proof=input+'.'+Buffer.from(sig).toString('base64url');
    check(await verify(env,proof,r,now));
    return proof;
  }catch{throw Error('holder_proof_unavailable');}
}
