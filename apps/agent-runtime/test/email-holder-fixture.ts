// Synthetic Core custodian. Only public metadata and the signed proof
// leave this fixture. No AKCS network call, key export or live account.
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { holderSigningInput, type SigningEnv } from '../src/email-holder-proof.js';
import type { HolderProofRequest } from '../src/federated-holder.js';

export async function fixture() {
  const key=LocalEs256Signer.generate();
  const {x,y}=key.publicJwk();
  const publicKeyJwk={x:x!,y:y!,kty:'EC' as const,crv:'P-256' as const};
  const addr=(n:string)=>'0x'+n.repeat(40);
  const site={origin:'https://home.example.invalid',estate:'test-home',chainId:11,audience:addr('2'),emailIssuer:addr('3')};
  const pins={issuer:'eip155:22:'+site.emailIssuer,kid:'email-holder:example',venue:'https://email.example.invalid',publicKeyJwk};
  const scope={origin:site.origin,estate:site.estate,subject:'eip155:11:'+addr('1'),audience:site.audience};
  const connection={holder:crypto.randomUUID(),request:crypto.randomUUID(),mailboxVersion:crypto.randomUUID()};
  const action={issuer:site.emailIssuer,purpose:'email.connect',operation:'send'} as const;
  const state={at:Date.now(),granted:true,token:true,evidence:true,count:0,approved:false,redirect:false};
  const request:HolderProofRequest={
    action,binding:{...scope,...connection,validUntil:state.at+3600000},expiresAt:state.at+30000,
    authorization:{decision:'match',validUntil:state.at+30000,delegationDigest:digest({delegation:1}),
      consentDigest:digest({consent:true}),intentDigest:digest({scope,action,connection,operation:'proof'})},
    nonce:crypto.randomUUID(),
  };
  let message='',inputDigest='';
  const env:SigningEnv={
    HOLDER_KEY:JSON.stringify(pins),HOLDER_SITE:JSON.stringify(site),
    HOLDER_AKCS:JSON.stringify({baseUrl:'https://custody.example.invalid',tenantId:'holder',keyId:'device'}),
    HOLDER_APPROVAL:{async authorizeSigning(proof) {
      if(!state.granted||state.approved||digest(proof)!==digest(request))return null;
      state.approved=true;
      return {proofDigest:digest(proof),validUntil:proof.expiresAt};
    }},
    HOLDER_AUTHORITY:{
      async workload(input){return {...input,token:'synthetic',expiresAt:state.at+(state.token?30000:120000)};},
      async evidence({request:r,issuedAt,proofDigest}) {
        if(digest(r)!==proofDigest||!state.approved)throw Error();
        message=holderSigningInput(site,pins,r,issuedAt,state.at);
        inputDigest='0x'+Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(message))).toString('hex');
        return {audience:pins.venue,evidenceToken:'test-release',expiresAt:r.expiresAt,
          inputDigest:state.evidence?inputDigest:digest({other:'operation'})};
      },
    },
    AKCS:{async fetch(req){
      if(req.redirect!=='manual'||req.headers.get('authorization')!=='Bearer synthetic'||
        req.headers.get('x-akcs-tenant-id')!=='holder')throw Error();
      if(state.redirect)return new Response(null,{status:302,headers:{location:'https://other.example.invalid/'}});
      const meta={protectionLevel:'CVM_WRAPPED',publicKeyJwk:{...publicKeyJwk,kid:'device'}};
      if(req.url==='https://custody.example.invalid/v1/keys/device/public-key')return Response.json(meta);
      if(req.url!=='https://custody.example.invalid/v1/keys/device/sign')throw Error();
      const body=await req.json() as {digest:string;authority:{audience:string;evidenceToken:string};signingPurpose:string};
      if(!inputDigest||body.digest!==inputDigest||body.authority.audience!==pins.venue||
        body.authority.evidenceToken!=='test-release'||body.signingPurpose!=='ES256_SHA256')throw Error();
      state.count++;
      const sig=await key.sign(new TextEncoder().encode(message));
      return Response.json({...meta,signatureEncoding:'RS_64',signature:'0x'+Buffer.from(sig).toString('hex')});
    }},
  };
  return {env,state,request,site,pins,now:()=>state.at};
}
