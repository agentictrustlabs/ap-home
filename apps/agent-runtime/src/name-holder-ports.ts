// The naming holder's private roles (ap-federation spec 464). Each has a
// separate release, a pinned site and just its own RPC binding to the estate.
// HTTP always refuses. Only a private service binding can call the methods.
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { HolderPrincipal, HolderIntent, HolderProofRequest } from './federated-holder.js';
import type { HomeScope } from './federated-credentials.js';
import { signNameProof, verifyNameProof } from './name-holder-proof.js';
import type { SigningEnv } from './email-holder-proof.js';
import type { NameHolderEnv } from './name-holder-worker.js';

type Port<K extends 'HOLDER_SESSION' | 'HOLDER_CUSTODY' | 'HOLDER_POLICY' | 'HOLDER_ENROLMENT'> =
  { HOLDER_SITE: string; ESTATE: NameHolderEnv[K] };

function valid(site: string, owner: HolderPrincipal, scope?: HomeScope) {
  const {estate,chainId,origin,audience} = JSON.parse(site);
  const now = Date.now();
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !estate || !/^https:\/\//.test(origin) ||
      new URL(origin).origin !== origin || owner?.role !== 'custody-grade' ||
      owner.estate !== estate || owner.origin !== origin || !/^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(owner.subject) ||
      !owner.subject.startsWith('eip155:' + chainId + ':') || !/^[0-9a-f-]{36}$/.test(owner.credential) ||
      !Number.isSafeInteger(owner.validUntil) || owner.validUntil <= now || owner.validUntil > now+30_000 ||
      (scope && (scope.estate !== estate || scope.origin !== origin || scope.audience !== audience ||
        scope.subject !== owner.subject))) throw Error('holder_scope_mismatch');
}

export class NameSessionPort extends WorkerEntrypoint<Port<'HOLDER_SESSION'>> {
  override async fetch() {return new Response(null,{status:404});}
  async verifySession(token: string) {
    // A consent handle only. A Home bearer token is never accepted here.
    if (typeof token !== 'string' || !/^home\.0x[a-f0-9]{40}\.[a-f0-9-]{36}$/.test(token)) return null;
    const owner = await this.env.ESTATE.verifySession(token);
    if (!owner) return null;
    valid(this.env.HOLDER_SITE,owner);
    const {subject,estate,origin,credential,role,validUntil} = owner;
    return {subject,estate,origin,credential,role,validUntil};
  }
}
export class NameCustodyPort extends WorkerEntrypoint<Port<'HOLDER_CUSTODY'>> {
  override async fetch() {return new Response(null,{status:404});}
  async hasCustody(owner: HolderPrincipal) {
    valid(this.env.HOLDER_SITE,owner);
    const ok = await this.env.ESTATE.hasCustody(owner);
    valid(this.env.HOLDER_SITE,owner);
    return ok === true;
  }
}
export class NamePolicyPort extends WorkerEntrypoint<Port<'HOLDER_POLICY'>> {
  override async fetch() {return new Response(null,{status:404});}
  async authorize(owner:HolderPrincipal,intent:HolderIntent,nonce?:string) {
    valid(this.env.HOLDER_SITE,owner,intent.scope);
    if (intent.operation!=='proof' || !('operationId' in intent) ||
        intent.action.issuer!==JSON.parse(this.env.HOLDER_SITE).nameIssuer) return null;
    const decision = await this.env.ESTATE.authorize(owner,intent,nonce);
    valid(this.env.HOLDER_SITE,owner,intent.scope);
    return decision;
  }
}
export class NameEnrolmentPort extends WorkerEntrypoint<Port<'HOLDER_ENROLMENT'>> {
  override async fetch() {return new Response(null,{status:404});}
  async read(scope: HomeScope, operationId: string, owner: HolderPrincipal) {
    if (typeof operationId !== 'string' || !/^0x(?!0{64}$)[a-f0-9]{64}$/.test(operationId)) throw Error('invalid_enrolment');
    valid(this.env.HOLDER_SITE,owner,scope);
    const held = await this.env.ESTATE.read(scope,operationId,owner);
    valid(this.env.HOLDER_SITE,owner,scope);
    const {name,quoteDigest,holder,validUntil} = held;
    return {name,quoteDigest,holder,validUntil};
  }
  /** The handle saved for this person's membership (spec 465 §4). */
  async readMember(scope: HomeScope, operationId: string, owner: HolderPrincipal) {
    if (typeof operationId !== 'string' || !/^0x(?!0{64}$)[a-f0-9]{64}$/.test(operationId)) throw Error('invalid_membership');
    valid(this.env.HOLDER_SITE,owner,scope);
    const held = await this.env.ESTATE.readMember(scope,operationId,owner);
    valid(this.env.HOLDER_SITE,owner,scope);
    const {holder,validUntil} = held;
    return {holder,validUntil};
  }
}
export class NameSigner extends WorkerEntrypoint<SigningEnv> {
  override async fetch() {return new Response(null,{status:404});}
  async sign(request:HolderProofRequest) {return signNameProof(this.env,request);}
}
export class NameEvidence extends WorkerEntrypoint<Pick<SigningEnv,'HOLDER_KEY'|'HOLDER_SITE'>> {
  override async fetch() {return new Response(null,{status:404});}
  async verify(proof:string,request:HolderProofRequest) {return verifyNameProof(this.env,proof,request);}
}

/** The issuer's authority asks this before it accepts a proof. The answer is
 * for one estate only: a proof scoped to another estate or origin gets null. */
export class NameReleasePort extends WorkerEntrypoint<{ HOLDER_SITE: string;
  ESTATE: { inspect(proof: HolderProofRequest): Promise<{ proofDigest: string; validUntil: number } | null> } }> {
  override async fetch() {return new Response(null,{status:404});}
  async inspect(proof: HolderProofRequest) {
    const {estate,chainId,origin,audience,nameIssuer} = JSON.parse(this.env.HOLDER_SITE);
    const b = proof?.binding, a = proof?.action;
    if (!b || !a || b.estate !== estate || b.origin !== origin || b.audience !== audience || a.issuer !== nameIssuer ||
        (a.purpose !== 'name.register' && a.purpose !== 'estate.member') || typeof b.subject !== 'string' || !b.subject.startsWith('eip155:' + chainId + ':')) return null;
    const decision = await this.env.ESTATE.inspect(proof);
    if (!decision || typeof decision.proofDigest !== 'string' || !Number.isSafeInteger(decision.validUntil) ||
        decision.validUntil <= Date.now()) return null;
    return {proofDigest:decision.proofDigest, validUntil:decision.validUntil};
  }
}
