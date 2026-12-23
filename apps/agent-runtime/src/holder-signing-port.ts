import { WorkerEntrypoint } from 'cloudflare:workers';
import { signEmailProof, type SigningEnv } from './email-holder-proof.js';
import type { HolderProofRequest } from './federated-holder.js';

export default class HolderSigner extends WorkerEntrypoint<SigningEnv> {
  async sign(request:HolderProofRequest) {return signEmailProof(this.env,request);}
  override async fetch() {return new Response(null,{status:404});}
}
