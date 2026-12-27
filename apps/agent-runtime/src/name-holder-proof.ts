// The holder proof for a name the person already owns (ap-federation spec
// 464) and for the estate's attestation that the person is its member (spec
// 465 §4). The only signing input is rebuilt from an authorized operation. No
// caller chooses a message, key, digest, endpoint or signing purpose. There is
// no mailbox on this path. The two shapes share no purpose and no binding
// field set, so a proof of one never verifies as the other.
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { jcsCanonicalize } from '@agenticprimitives/types';
import { signHolderProof, type HolderKey, type SigningEnv } from './email-holder-proof.js';
import type { HolderProofRequest } from './federated-holder.js';

export interface NameHolderSite {origin:string;estate:string;chainId:number;audience:string;nameIssuer:string}
const exact=(v:object,keys:string)=>v&&Object.keys(v).sort().join(' ')===keys;
const addr=(v:unknown)=>typeof v==='string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);
const hash=(v:unknown)=>typeof v==='string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const opaque=(v:unknown)=>typeof v==='string' && /^[\w-]{22,128}$/.test(v);
const id=(v:string)=>typeof v==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(v);
const number=(v:number)=>Number.isSafeInteger(v)&&v>0;
const enc=(v:object)=>Buffer.from(jcsCanonicalize(v)).toString('base64url');
function check(ok:unknown):asserts ok {if(!ok) throw Error('holder_proof_unavailable');}
/** One membership per agent and estate. Every layer recomputes it. */
export const memberOperation=(subject:string,estate:string,origin:string)=>digest({type:'estate.member.v1',subject,estate,origin});

export function nameSigningInput(site:NameHolderSite,key:HolderKey,r:HolderProofRequest,iat:number,now:number) {
  const {issuer,kid,publicKeyJwk:k}=key;
  const {subject,estate,audience,origin,validUntil}=r.binding;
  check(exact(site,'audience chainId estate nameIssuer origin')&&number(site.chainId)&&
    site.estate===estate&&/^[a-z][a-z0-9-]{1,62}$/.test(estate)&&origin===site.origin&&
    origin.startsWith('https://')&&new URL(origin).origin===origin&&addr(audience)&&site.audience===audience&&
    addr(site.nameIssuer)&&site.nameIssuer!==audience&&id(kid)&&
    exact(key,'issuer kid publicKeyJwk venue')&&key.venue.startsWith('https://')&&new URL(key.venue).origin===key.venue&&
    key.venue!==origin&&/^eip155:[1-9][0-9]*:0x[0-9a-f]{40}$/.test(issuer)&&
    issuer.split(':')[2]===site.nameIssuer&&exact(k,'crv kty x y')&&k.crv==='P-256'&&k.kty==='EC'&&
    [k.x,k.y].every(x=>typeof x==='string'&&/^[\w-]{43}$/.test(x)&&Buffer.from(x,'base64url').toString('base64url')===x));
  // A member binding has no name fields; its operation id is recomputed here.
  const b=r.binding as unknown as Record<string,unknown>;
  const member=exact(b,'audience estate holder operationId origin request subject validUntil');
  check(exact(r,'action authorization binding expiresAt nonce')&&'operationId' in r.binding&&
    (member||exact(r.binding,'audience estate holder name operationId origin quoteDigest request subject validUntil'))&&
    subject.startsWith('eip155:'+site.chainId+':')&&subject.split(':').length===3&&addr(subject.split(':')[2]!)&&
    number(iat)&&number(now)&&iat*1000<=now&&number(r.expiresAt)&&r.expiresAt>now&&
    r.expiresAt-iat*1000<31000&&r.expiresAt<=now+30000&&number(validUntil)&&
    validUntil>=r.expiresAt&&validUntil<=now+3600000&&opaque(r.nonce));
  const {holder,request,operationId,quoteDigest,name}=b;
  check(hash(operationId)&&request===operationId&&opaque(holder)&&holder!==operationId&&(member
    ? operationId===memberOperation(subject,estate,origin)
    : hash(quoteDigest)&&typeof name==='string'&&/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(name)));
  const {authorization:a}=r;
  const action=r.action as {issuer:string;purpose:string;operation:string;reference?:string};
  const {operation,reference}=action;
  check(action.issuer===site.nameIssuer&&exact(action,'issuer operation purpose reference')&&(member
    // A member offer handle is the station's `b` reference, never a name's.
    ? action.purpose==='estate.member'&&(operation==='offer'
      ? opaque(reference)&&reference!==operationId&&reference!.startsWith('b') : operation==='member'&&reference===operationId)
    : action.purpose==='name.register'&&(operation==='offer' ? opaque(reference)&&reference!==operationId
      : (operation==='enrol'||operation==='registered')&&reference===operationId)));
  const intent={scope:{subject,estate,origin,audience},operation:'proof',operationId,action};
  check(exact(a,'consentDigest decision delegationDigest intentDigest validUntil')&&a.decision==='match'&&
    hash(a.consentDigest)&&hash(a.delegationDigest)&&a.intentDigest===digest(intent)&&
    number(a.validUntil)&&a.validUntil>=r.expiresAt);
  return enc({alg:'ES256',kid,typ:'ap-name-holder+jwt'})+'.'+enc({
    request:r,iss:origin,sub:subject,aud:issuer,iat,exp:Math.ceil(r.expiresAt/1000),jti:r.nonce,
  });
}

export async function verifyNameProof(env:Pick<SigningEnv,'HOLDER_KEY'|'HOLDER_SITE'>,proof:string,r:HolderProofRequest,now=Date.now) {
  try {
    check(typeof proof==='string'&&proof.length<=16384&&/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(proof));
    const [,payload,signature]=proof.split('.');
    const {iat}=JSON.parse(Buffer.from(payload!,'base64url').toString('utf8'));
    const key:HolderKey=JSON.parse(env.HOLDER_KEY);
    const input=nameSigningInput(JSON.parse(env.HOLDER_SITE),key,r,iat,now());
    const bytes=Buffer.from(signature!,'base64url');
    check(proof===input+'.'+bytes.toString('base64url'));
    const jwk=await crypto.subtle.importKey('jwk',key.publicKeyJwk,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
    return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},jwk,Uint8Array.from(bytes),new TextEncoder().encode(input))&&
      r.expiresAt>now();
  }catch{return false;}
}

export function signNameProof(env:SigningEnv,request:HolderProofRequest,now=Date.now) {
  return signHolderProof<NameHolderSite>(env,request,now,nameSigningInput,verifyNameProof);
}
