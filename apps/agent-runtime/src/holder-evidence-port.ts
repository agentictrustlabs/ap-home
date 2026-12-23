import { WorkerEntrypoint } from 'cloudflare:workers';
import { verifyEmailProof, type SigningEnv } from './email-holder-proof.js';
import type { HolderProofRequest } from './federated-holder.js';

export default class HolderEvidence extends WorkerEntrypoint<Pick<SigningEnv,'HOLDER_KEY'|'HOLDER_SITE'>> {
  async verify(proof:string,request:HolderProofRequest) {return verifyEmailProof(this.env,proof,request);}
  override async fetch() {return new Response(null,{status:404});}
}
