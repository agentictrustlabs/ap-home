// Each private role has a separate release, a pinned site and just its own RPC
// binding to the estate. HTTP always refuses. Only a private service binding can call the RPC methods.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { checkedMailboxView, checkedMailbox, HOLDER_MAILBOX, type HolderMailbox, type HolderPrincipal, type HolderIntent } from './federated-holder.js';
import type { HomeScope } from './federated-credentials.js';
import type { EmailHolderEnv } from './federated-holder-worker.js';

type Port<K extends 'HOLDER_SESSION' | 'HOLDER_CUSTODY' | 'HOLDER_MAILBOX' | 'HOLDER_POLICY'> =
  { HOLDER_SITE: string; ESTATE: EmailHolderEnv[K] };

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

export class SessionPort extends WorkerEntrypoint<Port<'HOLDER_SESSION'>> {
  override async fetch() {return new Response(null,{status:404});}
  async verifySession(token: string) {
    const owner = await this.env.ESTATE.verifySession(token);
    if (!owner) return null;
    valid(this.env.HOLDER_SITE,owner);
    const {subject,estate,origin,credential,role,validUntil} = owner;
    return {subject,estate,origin,credential,role,validUntil};
  }
}
export class CustodyPort extends WorkerEntrypoint<Port<'HOLDER_CUSTODY'>> {
  override async fetch() {return new Response(null,{status:404});}
  async hasCustody(owner: HolderPrincipal) {
    valid(this.env.HOLDER_SITE,owner);
    const ok = await this.env.ESTATE.hasCustody(owner);
    valid(this.env.HOLDER_SITE,owner);
    return ok === true;
  }
}
export class MailboxPort extends WorkerEntrypoint<Port<'HOLDER_MAILBOX'>> {
  override async fetch() {return new Response(null,{status:404});}
  async read(scope: HomeScope, key: typeof HOLDER_MAILBOX, owner: HolderPrincipal) {
    if (key !== HOLDER_MAILBOX || !scope) throw Error('invalid_mailbox');
    valid(this.env.HOLDER_SITE,owner,scope);
    const mailbox = await this.env.ESTATE.read(scope,key,owner);
    valid(this.env.HOLDER_SITE,owner,scope);
    return checkedMailboxView(mailbox,scope);
  }
  async compareAndSet(scope: HomeScope, key: typeof HOLDER_MAILBOX, revision: number, next: HolderMailbox, owner: HolderPrincipal) {
    if (key !== HOLDER_MAILBOX || !scope || !Number.isSafeInteger(revision) || revision < 0 ||
        checkedMailbox(next,scope)?.revision !== revision+1) throw Error('invalid_mailbox');
    valid(this.env.HOLDER_SITE,owner,scope);
    const written = await this.env.ESTATE.compareAndSet(scope,key,revision,next,owner);
    if (typeof written !== 'boolean') throw Error('mailbox_unavailable');
    return written;
  }
}

export class PolicyPort extends WorkerEntrypoint<Port<'HOLDER_POLICY'>> {
  override async fetch() {return new Response(null,{status:404});}
  async authorize(owner:HolderPrincipal,intent:HolderIntent,nonce?:string) {
    valid(this.env.HOLDER_SITE,owner,intent.scope);
    if (intent.operation==='proof' && intent.action.issuer!==JSON.parse(this.env.HOLDER_SITE).emailIssuer) return null;
    const decision = await this.env.ESTATE.authorize(owner,intent,nonce);
    valid(this.env.HOLDER_SITE,owner,intent.scope);
    return decision;
  }
}
