// Private service-binding entrypoints. The only bearer hop is to this estate's
// own Home for exact session revocation. There is no URL fallback.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { actorOfSession, callInteractionsInternal, type Env } from './index.js';
import { verifyHomeSession } from './custody-oidc.js';
import type { HomeScope } from './federated-credentials.js';
import { HOLDER_CLOCK_MARGIN_MS, HOLDER_MAILBOX, type HolderMailbox, type MailboxView, type HolderPrincipal, type HolderAuthorization, type HolderIntent, type HolderProofRequest } from './federated-holder.js';
import type { Limits } from './holder-email-policy.js';
import type { MailboxRequest } from './federated-mailbox.js';
import type { NameAccessRequest } from './federated-name-access.js';
import { credentialHomeOrigin } from './origins.js';

function requireHolder(test: unknown): asserts test {
  if (!test) throw Error('holder_authorization_unavailable');
}

export function holderScope(env: Env, subject: string): HomeScope {
  const {ESTATE_ID:estate, FEDERATED_HOME_ORIGIN:origin, FEDERATED_CREDENTIALS_PROFILE:profile} = env;
  requireHolder(estate && profile && origin && credentialHomeOrigin(origin,origin,env.ALLOWED_ORIGINS) === origin &&
    /^eip155:[1-9][0-9]*:0x[a-f0-9]{40}$/.test(subject) && subject.split(':')[1] === env.CHAIN_ID);
  const {audience} = JSON.parse(profile);
  requireHolder(typeof audience === 'string' && /^0x[a-f0-9]{40}$/.test(audience) && !/^0x0+$/.test(audience));
  return {estate,origin,subject,audience};
}

export async function liveBearer(env: Env, token: string, subject: string) {
  const {origin} = holderScope(env,subject);
  requireHolder(env.HOLDER_HOME_AUTH && token.length <= 16_384 && !/\s/.test(token));
  // A private service binding does not populate the browser's Host and scheme.
  // OpenNext uses these to reconstruct the issuer origin. Only holderScope's
  // validated HTTPS pin may supply them, never the incoming request headers.
  const { host } = new URL(origin);
  const result = await env.HOLDER_HOME_AUTH.fetch(new Request(origin + '/me/holder-session', {
    redirect:'manual', headers:{
      host, 'x-forwarded-host':host, 'x-forwarded-proto':'https',
      authorization:'Bearer ' + token, 'cache-control':'no-store',
    },
  }));
  const expiry = Number(result.headers.get('x-ap-session-exp')) * 1000;
  requireHolder(result.status === 204 && Number.isSafeInteger(expiry) && expiry > Date.now());
  return Math.min(expiry, Date.now() + 30_000 - HOLDER_CLOCK_MARGIN_MS);
}

export async function mailboxCall(env: Env, subject: string, input: MailboxRequest) {
  const {subject:owner} = holderScope(env,subject);
  const op = input.action === 'grant' ? 'internal.holder.grant' : 'internal.holder.mailbox';
  try {
    return await callInteractionsInternal(env,owner.split(':')[2]!,op,input);
  } catch { throw Error('holder_authorization_unavailable'); }
}

/** The naming issuer's agent, from the installed credential profile. */
export function nameIssuer(env: Pick<Env,'FEDERATED_CREDENTIALS_PROFILE'>) {
  const account = JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE ?? '{}').profiles?.NameRegistered?.account;
  requireHolder(typeof account === 'string' && /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(account) && !/:0x0{40}$/.test(account));
  return account.split(':')[2]!;
}

/** The member type's issuer, only where this estate's profile offers it. It is
 * the naming issuer's account or the installation is refused. */
export function memberIssuer(env: Pick<Env,'FEDERATED_CREDENTIALS_PROFILE'>) {
  const account = JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE ?? '{}').profiles?.EstateMember?.account;
  if (account === undefined) return undefined;
  const issuer = nameIssuer(env);
  requireHolder(typeof account === 'string' && account.split(':')[2] === issuer && account.split(':').length === 3);
  return issuer;
}

export async function nameCall(env: Env, subject: string, input: NameAccessRequest) {
  const {subject:owner} = holderScope(env,subject);
  try {
    return await callInteractionsInternal(env,owner.split(':')[2]!,'internal.holder.name',input);
  } catch { throw Error('holder_authorization_unavailable'); }
}

// The naming holder's private ports (ap-federation spec 464). Each is a
// separate service binding. A session handle is one consent the person's own
// Home command opened; no bearer token is accepted on this path.
export class NameHolderSession extends WorkerEntrypoint<Env> {
  async verifySession(token: string): Promise<HolderPrincipal | null> {
    try {
      const handle = /^home\.(0x[a-f0-9]{40})\.([a-f0-9-]{36})$/.exec(token);
      if (!handle) return null;
      const out = await nameCall(this.env,'eip155:'+this.env.CHAIN_ID+':'+handle[1],{action:'redeem',reference:handle[2]!});
      return out.owner as HolderPrincipal;
    } catch { return null; }
  }
}
export class NameHolderCustody extends WorkerEntrypoint<Env> {
  async hasCustody(owner: HolderPrincipal) {
    try { return (await nameCall(this.env,owner.subject,{action:'custody',owner})).authorized === true; }
    catch { return false; }
  }
}
export class NameHolderPolicy extends WorkerEntrypoint<Env> {
  async authorize(owner:HolderPrincipal,intent:HolderIntent,nonce?:string):Promise<HolderAuthorization|null> {
    try { return (await nameCall(this.env,owner.subject,{action:'authorize',owner,intent,nonce})).authorization as HolderAuthorization; }
    catch { return null; }
  }
}
export class NameHolderEnrolment extends WorkerEntrypoint<Env> {
  async read(scope: HomeScope, operationId: string, owner: HolderPrincipal) {
    requireHolder(scope?.subject === owner?.subject);
    const out = await nameCall(this.env,owner.subject,{action:'enrolment',owner,operationId});
    requireHolder(out.enrolment && typeof out.enrolment === 'object');
    return out.enrolment as {name:string;quoteDigest:string;holder:string;validUntil:number};
  }
  async readMember(scope: HomeScope, operationId: string, owner: HolderPrincipal) {
    requireHolder(scope?.subject === owner?.subject);
    const out = await nameCall(this.env,owner.subject,{action:'membership',owner,operationId});
    requireHolder(out.membership && typeof out.membership === 'object');
    return out.membership as {holder:string;validUntil:number};
  }
}
type NameDecision = {proofDigest:string; validUntil:number};
async function nameRelease(env: Env, action:'sign'|'inspect', proof:HolderProofRequest):Promise<NameDecision|null> {
  try {
    const {proofDigest,validUntil} = await nameCall(env,proof.binding.subject,{action,proof});
    requireHolder(typeof proofDigest==='string' && typeof validUntil==='number' && validUntil>Date.now());
    return {proofDigest,validUntil};
  } catch { return null; }
}
/** The custodian's question before it signs. */
export class NameHolderSigning extends WorkerEntrypoint<Env> {
  authorizeSigning(proof:HolderProofRequest) { return nameRelease(this.env,'sign',proof); }
}
/** The issuer authority's and the evidence broker's question about a signed proof. */
export class NameHolderRelease extends WorkerEntrypoint<Env> {
  inspect(proof:HolderProofRequest) { return nameRelease(this.env,'inspect',proof); }
}

export class HolderSession extends WorkerEntrypoint<Env> {
  async verifySession(token: string): Promise<HolderPrincipal | null> {
    try {
      const handle = /^home\.(0x[a-f0-9]{40})\.([a-f0-9-]{36})$/.exec(token);
      if (handle) {
        const subject = 'eip155:'+this.env.CHAIN_ID+':'+handle[1];
        const out = await mailboxCall(this.env,subject,{action:'redeem',reference:handle[2]!});
        return out.owner as HolderPrincipal;
      }
      const who = await verifyHomeSession(token,this.env);
      if (!who.ok || who.principal.role !== 'custody-grade' || who.principal.madeBy === 'demo-persona') return null;
      const subject = who.caip.toLowerCase();
      const validUntil = await liveBearer(this.env, token, subject);
      const {credential:actor} = await actorOfSession(this.env,who,token);
      if (!actor) return null;
      const out = await mailboxCall(this.env,subject,{action:'session',actor,validUntil});
      return out.owner as HolderPrincipal;
    } catch { return null; }
  }
}

export class HolderCustody extends WorkerEntrypoint<Env> {
  async hasCustody(owner: HolderPrincipal) {
    try {
      return (await mailboxCall(this.env,owner.subject,{action:'custody',owner})).authorized === true;
    } catch { return false; }
  }
}

export class HolderMailboxVault extends WorkerEntrypoint<Env> {
  async read(scope: HomeScope, key: typeof HOLDER_MAILBOX, owner: HolderPrincipal) {
    const result = await mailboxCall(this.env,owner.subject,{action:'read',scope,key,owner});
    requireHolder(result.mailbox !== undefined);
    return result.mailbox as MailboxView | null;
  }
  async compareAndSet(scope: HomeScope, key: typeof HOLDER_MAILBOX, revision: number, next: HolderMailbox, owner: HolderPrincipal) {
    const result = await mailboxCall(this.env,owner.subject,{action:'write',scope,key,owner,revision,next});
    requireHolder(typeof result.written === 'boolean');
    return result.written;
  }
}

// Separate service bindings for policy, the custodian and the issuer authority.
// A holder policy decision alone can neither sign a proof nor retrieve an address.
export class HolderPolicy extends WorkerEntrypoint<Env> {
  async authorize(owner:HolderPrincipal,intent:HolderIntent,nonce?:string):Promise<HolderAuthorization|null> {
    try {
      const out = await mailboxCall(this.env,owner.subject,{action:'authorize',owner,intent,nonce});
      return out.authorization as HolderAuthorization;
    } catch { return null; }
  }
}

type Decision = {proofDigest:string; validUntil:number};
export class HolderSigning extends WorkerEntrypoint<Env> {
  async authorizeSigning(proof:HolderProofRequest):Promise<Decision|null> {
    try {
      const {proofDigest,validUntil} = await mailboxCall(this.env,proof.binding.subject,{action:'sign',proof});
      requireHolder(typeof proofDigest==='string' && typeof validUntil==='number' && validUntil>Date.now());
      return {proofDigest,validUntil};
    } catch { return null; }
  }
}

export class HolderRelease extends WorkerEntrypoint<Env> {
  async inspect(proof:HolderProofRequest):Promise<(Decision & {limits:Limits})|null> {
    try {
      const {proofDigest,validUntil,limits} = await mailboxCall(this.env,proof.binding.subject,{action:'inspect',proof});
      requireHolder(typeof proofDigest==='string' && typeof validUntil==='number' && validUntil>Date.now());
      return {proofDigest,validUntil,limits:limits as Limits};
    } catch { return null; }
  }
  async deliver(proof:HolderProofRequest) {
    const out = await mailboxCall(this.env,proof.binding.subject,{action:'deliver',proof});
    const {proofDigest,request,mailboxVersion,address} = out;
    requireHolder(proof.expiresAt>Date.now() && typeof proofDigest==='string' && typeof request==='string' &&
      typeof mailboxVersion==='string' && typeof address==='string');
    return {proofDigest,request,mailboxVersion,address};
  }
}

// The evidence service rechecks consent without delivery or rate-limit access.
export class HolderApprovalReader extends WorkerEntrypoint<Env> {
  async inspect(proof:HolderProofRequest):Promise<Decision|null> {
    try {
      const {proofDigest,validUntil} = await mailboxCall(this.env,proof.binding.subject,{action:'inspect',proof});
      requireHolder(typeof proofDigest==='string' && typeof validUntil==='number' && validUntil>Date.now());
      return {proofDigest,validUntil};
    } catch { return null; }
  }
}
