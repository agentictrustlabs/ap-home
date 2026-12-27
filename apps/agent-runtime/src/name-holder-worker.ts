// Private installation of the holder ceremony for a name the person already
// owns (ap-federation spec 464). It accepts only a one-use consent handle the
// person's own Home command opened. It has no mailbox and receives no bearer.
import { createFederatedHolderBinding, type FederatedHolderConfig, type HolderPrincipal } from './federated-holder.js';
import type { HomeScope } from './federated-credentials.js';

type Held = NonNullable<Awaited<ReturnType<NonNullable<FederatedHolderConfig['enrolment']>['read']>>>;
export interface NameHolderEnv {
  HOLDER_SITE: string;
  HOLDER_SESSION: Pick<FederatedHolderConfig,'verifySession'>;
  HOLDER_CUSTODY: Pick<FederatedHolderConfig,'hasCustody'>;
  HOLDER_POLICY: Pick<FederatedHolderConfig,'authorize'>;
  HOLDER_ENROLMENT: {read(scope:HomeScope,operationId:string,owner:HolderPrincipal):Promise<Held>;
    readMember(scope:HomeScope,operationId:string,owner:HolderPrincipal):Promise<{holder:string;validUntil:number}>};
  HOLDER_SIGNER: Pick<FederatedHolderConfig,'sign'>;
  HOLDER_EVIDENCE: Pick<FederatedHolderConfig,'verify'>;
}

export function createNameHolderWorker(env:NameHolderEnv, now:()=>number = Date.now) {
  const site = JSON.parse(env.HOLDER_SITE);
  const ports = [env.HOLDER_SESSION, env.HOLDER_CUSTODY, env.HOLDER_POLICY,
    env.HOLDER_ENROLMENT, env.HOLDER_SIGNER, env.HOLDER_EVIDENCE];
  if (!site || Object.keys(site).sort().join(' ') !== 'audience chainId emailIssuer estate nameIssuer origin' ||
      !Number.isSafeInteger(site.chainId) || site.chainId<=0 ||
      new Set([site.audience,site.emailIssuer,site.nameIssuer]).size!==3 ||
      ports.some(p=>!p) || new Set(ports).size!==ports.length) throw Error('invalid_holder_release');
  const {estate,origin,audience,chainId,emailIssuer,nameIssuer} = site;
  const refused = async ():Promise<never> => { throw Error('holder_refused'); };
  return createFederatedHolderBinding({
    // The core names both issuers so that neither can stand in for the other.
    // This installation serves name proofs and, through the same issuer, the
    // estate's member attestation. The owner's object refuses a member consent
    // where the estate does not offer that type.
    scope:{estate,origin,audience}, issuers:{EmailVerified:emailIssuer,NameRegistered:nameIssuer,EstateMember:nameIssuer}, now,
    async verifySession(token) {
      const p = await env.HOLDER_SESSION.verifySession(token);
      if (!p || p.estate!==estate || p.origin!==origin || p.role!=='custody-grade' ||
          !p.subject.startsWith('eip155:'+chainId+':')) return null;
      const {subject,role,credential,validUntil}=p;
      return {subject,role,credential,validUntil,estate,origin};
    },
    hasCustody:principal=>env.HOLDER_CUSTODY.hasCustody(principal),
    async authorize(principal,intent,nonce) {
      if (intent.operation!=='proof' || !('operationId' in intent) || intent.action.issuer!==nameIssuer) return null;
      return env.HOLDER_POLICY.authorize(principal,intent,nonce);
    },
    vault:{read:refused,compareAndSet:refused},
    enrolment:{read:(scope,operationId,principal)=>env.HOLDER_ENROLMENT.read(scope,operationId,principal)},
    membership:{read:(scope,operationId,principal)=>env.HOLDER_ENROLMENT.readMember(scope,operationId,principal)},
    sign:request=>env.HOLDER_SIGNER.sign(request),
    verify:(proof,request)=>env.HOLDER_EVIDENCE.verify(proof,request),
  });
}

export default {
  async fetch(request:Request, env:NameHolderEnv) {
    try { return await createNameHolderWorker(env).fetch(request); }
    catch {
      return Response.json({state:'unavailable'}, {status:503,headers:{'cache-control':'no-store'}});
    }
  },
};
