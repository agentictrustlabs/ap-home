// Private email-only installation of the holder ceremony. The estate's
// session reader is the only dependency that receives a Home bearer token.
import { createFederatedHolderBinding, type FederatedHolderConfig } from './federated-holder.js';

export interface EmailHolderEnv {
  HOLDER_SITE: string;
  HOLDER_SESSION: Pick<FederatedHolderConfig,'verifySession'>;
  HOLDER_CUSTODY: Pick<FederatedHolderConfig,'hasCustody'>;
  HOLDER_POLICY: Pick<FederatedHolderConfig,'authorize'>;
  HOLDER_MAILBOX: FederatedHolderConfig['vault'];
  HOLDER_SIGNER: Pick<FederatedHolderConfig,'sign'>;
  HOLDER_EVIDENCE: Pick<FederatedHolderConfig,'verify'>;
}

export function createEmailHolderWorker(env:EmailHolderEnv, now:()=>number = Date.now) {
  const site = JSON.parse(env.HOLDER_SITE);
  const ports = [env.HOLDER_SESSION, env.HOLDER_CUSTODY, env.HOLDER_POLICY,
    env.HOLDER_MAILBOX, env.HOLDER_SIGNER, env.HOLDER_EVIDENCE];
  if (!site || Object.keys(site).sort().join(' ') !== 'audience chainId emailIssuer estate origin' ||
      !Number.isSafeInteger(site.chainId) || site.chainId<=0 || site.audience===site.emailIssuer ||
      ports.some(p=>!p) || new Set(ports).size!==ports.length) throw Error('invalid_holder_release');
  const {estate,origin,audience,chainId,emailIssuer} = site;
  return createFederatedHolderBinding({
    scope:{estate,origin,audience}, issuers:{EmailVerified:emailIssuer}, now,
    async verifySession(token) {
      const p = await env.HOLDER_SESSION.verifySession(token);
      // Rebuild the principal so diagnostics, a copied bearer or extra app
      // claims from the session service cannot escape to the other bindings.
      if (!p || p.estate!==estate || p.origin!==origin || p.role!=='custody-grade' ||
          !p.subject.startsWith('eip155:'+chainId+':')) return null;
      const {subject,role,credential,validUntil}=p;
      return {subject,role,credential,validUntil,estate,origin};
    },
    hasCustody:principal=>env.HOLDER_CUSTODY.hasCustody(principal),
    authorize:(principal,intent,nonce)=>env.HOLDER_POLICY.authorize(principal,intent,nonce),
    vault:{
      read:(scope,key,principal)=>env.HOLDER_MAILBOX.read(scope,key,principal),
      compareAndSet:(scope,key,revision,next,principal)=>env.HOLDER_MAILBOX.compareAndSet(scope,key,revision,next,principal),
    },
    sign:request=>env.HOLDER_SIGNER.sign(request),
    verify:(proof,request)=>env.HOLDER_EVIDENCE.verify(proof,request),
  });
}

export default {
  async fetch(request:Request, env:EmailHolderEnv) {
    try { return await createEmailHolderWorker(env).fetch(request); }
    catch {
      return Response.json({state:'unavailable'}, {status:503,headers:{'cache-control':'no-store'}});
    }
  },
};
