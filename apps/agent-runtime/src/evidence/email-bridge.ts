// The access credentials below belong only to these private decision Workers.
// A default Worker needs an event handler. Only service RPC is usable.
// The requester cannot select the upstream, supply approval or create a JWT.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import type { SigningEnv } from '../email-holder-proof.js';
import type { HolderProofRequest } from '../federated-holder.js';
import {callBroker, type Bridge} from './email-transport.js';

type Approval = SigningEnv['HOLDER_AUTHORITY'];
type HolderEvidence = Parameters<Approval['evidence']>[0];
export class HolderBridge extends WorkerEntrypoint<Bridge & {
  HOLDER_CURRENT:{inspect(proof:HolderProofRequest):Promise<{proofDigest:string;validUntil:number}|null>};
}> {
  override async fetch() {return new Response(null,{status:404});}
  async workload(access:Parameters<Approval['workload']>[0]){
    return callBroker(this.env,'holder',{operation:'workload',access});
  }
  async evidence(release:HolderEvidence) {
    const original=structuredClone(release);
    const decision=await this.env.HOLDER_CURRENT.inspect(original.request);
    if(!decision || decision.proofDigest!==original.proofDigest || decision.validUntil!==original.request.expiresAt ||
      decision.validUntil<=Date.now()) throw Error('approval_unavailable');
    return callBroker(this.env,'holder',{operation:'holder',release:original,
      decision:{proofDigest:decision.proofDigest,validUntil:decision.validUntil}});
  }
}

export interface IssuerDecision {
  reservationDigest:string;subject:string;validUntil:number;grantDigest:string;freshUntil:number;
}
export class IssuerBridge extends WorkerEntrypoint<Bridge & {
  ISSUER_STATE:{current(reservationDigest:string):Promise<IssuerDecision|null>};
}> {
  override async fetch() {return new Response(null,{status:404});}
  async workload(access:object) {
    return callBroker(this.env,'issuer',{operation:'workload',access});
  }
  async issuanceEvidence(reservation:object,claims:object) {
    const decision=await this.env.ISSUER_STATE.current(credentialDigestOf(reservation));
    if(!decision || decision.freshUntil<=Date.now()) throw Error('approval_unavailable');
    const out=await callBroker(this.env,'issuer',{operation:'issue',reservation,claims,decision});
    if(decision.freshUntil<=Date.now()) throw Error('approval_expired');
    return out;
  }
  async signConnection(receipt:object,reservation:object) {
    const decision=await this.env.ISSUER_STATE.current(credentialDigestOf(reservation));
    if(!decision || decision.freshUntil<=Date.now()) throw Error('approval_unavailable');
    const out=await callBroker(this.env,'issuer',{operation:'receipt',reservation,receipt,decision});
    if(typeof out.receipt!=='string'|| decision.freshUntil<=Date.now())throw Error('approval_expired');
    return out.receipt;
  }
}

export class VaultKeys extends WorkerEntrypoint<Bridge> {
  override async fetch() {return new Response(null,{status:404});}
  async workload(access:object) {
    return callBroker(this.env,'vault',{operation:'workload',access});
  }
}
