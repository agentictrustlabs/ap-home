// The encrypted mailbox uses a distinct person-approved delegation. No address,
// bearer or issued credential is kept in this object's authorization index.
import { buildVaultRecordScopeCaveat, decodeTimestampTerms, ROOT_AUTHORITY, VAULT_RECORD_SCOPE_ENFORCER } from '@agenticprimitives/delegation';
import type { Address, Hex } from 'viem';
import { checkedMailbox, HOLDER_MAILBOX, type HolderMailbox, type HolderPrincipal, type HolderIntent, type HolderProofRequest } from './federated-holder.js';
import type { HomeScope } from './federated-credentials.js';
import type { Env, IncomingDelegation } from './index.js';
import type { ActorCredential } from './stands-for.js';
import { EmailConsent, emailIssuer, privateLimits } from './holder-email-policy.js';
import { vaultServerId } from './vault-server-id.js';

type Settings = Pick<Env, 'INTERACTIONS_SERVICE_SA' | 'TIMESTAMP_ENFORCER' | 'VALUE_ENFORCER' | 'VAULT_SERVER_ID' | 'FEDERATED_CREDENTIALS_PROFILE' | 'HOLDER_LIMIT_KEY'>;
type Ticket = { owner: HolderPrincipal; actor: ActorCredential; consent?: EmailConsent };
type Request = { owner: HolderPrincipal; scope: HomeScope; key: typeof HOLDER_MAILBOX };
export type MailboxRequest =
  | { action: 'session'; actor: ActorCredential; validUntil: number }
  | { action: 'consent'; actor: ActorCredential; validUntil: number; intent: HolderIntent }
  | { action: 'redeem'; reference:string }
  | { action: 'authorize'; owner:HolderPrincipal; intent:HolderIntent; nonce?:string }
  | { action: 'sign'; proof: HolderProofRequest }
  | { action: 'inspect'; proof: HolderProofRequest }
  | { action: 'deliver'; proof: HolderProofRequest }
  | { action: 'grant'; actor: ActorCredential; validUntil: number; wire: IncomingDelegation }
  | { action: 'ready'; actor: ActorCredential; validUntil: number }
  | { action: 'custody'; owner: HolderPrincipal }
  | (Request & { action: 'read' })
  | (Request & { action: 'write'; revision: number; next: HolderMailbox });

export interface MailboxPorts {
  load(): Promise<IncomingDelegation | undefined>;
  store(wire: IncomingDelegation): Promise<void>;
  // The actual account and DelegationManager checks run on every access.
  custody(actor: ActorCredential): Promise<boolean>;
  verify(wire: IncomingDelegation): Promise<boolean>;
  delegationDigest(wire: IncomingDelegation): string;
  read(wire: IncomingDelegation): Promise<HolderMailbox | null>;
  write(wire: IncomingDelegation, next: HolderMailbox): Promise<void>;
}

const address = (x: unknown): x is Address => typeof x === 'string' && /^0x[a-f0-9]{40}$/i.test(x) && !/^0x0{39}[01]$/i.test(x);
const exact = (a: object, b: object) => Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([k,v]) => Object.hasOwn(b,k) && b[k as keyof typeof b] === v);
function check(value: unknown): asserts value {
  if (!value) throw Error('private_mailbox_refused');
}

// Require the exact canonical scope, no wildcard or other record, zero value,
// and at most 90 minutes remaining. A general interactions grant is ineligible.
export function mailboxExpiry(env: Settings, account: Address, wire: IncomingDelegation, now: number): number {
  const delegate = env.INTERACTIONS_SERVICE_SA;
  check(address(delegate) && delegate.toLowerCase() !== account && address(env.TIMESTAMP_ENFORCER) && address(env.VALUE_ENFORCER));
  check(wire.delegator.toLowerCase() === account && wire.delegate.toLowerCase() === delegate.toLowerCase() &&
    wire.authority === ROOT_AUTHORITY && /^(0|[1-9][0-9]{0,77})$/.test(wire.salt) && BigInt(wire.salt)<(1n<<256n) &&
    /^0x(?:[a-fA-F0-9]{2}){1,4096}$/.test(wire.signature) && Array.isArray(wire.caveats) && wire.caveats.length === 3);
  const terms = new Map<string, Hex>();
  for (const c of wire.caveats) {
    check(address(c.enforcer) && (c.args === undefined || c.args === '0x'));
    terms.set(c.enforcer.toLowerCase(), c.terms);
  }
  const clock = terms.get(env.TIMESTAMP_ENFORCER.toLowerCase());
  const server = vaultServerId(env);
  check(terms.size === 3 && clock && /^0x[0-9a-f]{128}$/i.test(clock) && !server.includes('*') &&
    terms.get(env.VALUE_ENFORCER.toLowerCase()) === '0x'+'0'.repeat(64) &&
    terms.get(VAULT_RECORD_SCOPE_ENFORCER.toLowerCase()) === buildVaultRecordScopeCaveat([
      { server, resources: ['vault:' + HOLDER_MAILBOX], ops: ['read','write'] },
    ]).terms);
  const {validAfter, validUntil} = decodeTimestampTerms(clock);
  const expiry = Number(validUntil) * 1000;
  check(validAfter * 1000n <= BigInt(now) && expiry > now && expiry <= now + 90 * 60_000);
  return expiry;
}

// Only the owner's object calls this under its serial writer. Session references
// are random, short-lived and memory-only. Eviction requires a fresh Home check.
export class MailboxAccess {
  private readonly tickets = new Map<string, Ticket>();

  async run(env: Settings, scope: HomeScope, input: MailboxRequest, deps: MailboxPorts, now = Date.now) {
    const account = scope.subject.split(':')[2] as Address;
    check(address(account) && account === account.toLowerCase());
    let ticket: Ticket;
    if (input.action === 'consent' || input.action === 'session' || input.action === 'grant' || input.action === 'ready') {
      check(Number.isSafeInteger(input.validUntil) && input.validUntil > now() && input.validUntil <= now() + 30_000);
      const {subject,estate,origin} = scope;
      ticket = {actor: input.actor, owner:{subject, estate, origin, role:'custody-grade',
        validUntil:input.validUntil, credential:crypto.randomUUID()}};
    } else {
      const current = 'proof' in input
        ? [...this.tickets.values()].find(t=>t.consent?.consentDigest &&
            t.consent.consentDigest===input.proof.authorization.consentDigest)
        : this.tickets.get(input.action==='redeem' ? input.reference : input.owner.credential);
      check(current && (!('owner' in input) || exact(current.owner,input.owner)) &&
        current.owner.subject === scope.subject && current.owner.estate === scope.estate && current.owner.origin === scope.origin);
      ticket = current;
    }
    const live = () => check(ticket.owner.validUntil > now());
    live();
    // A previously issued ticket pins the actor. Recheck its live custody
    // and the stored delegation independently before any mailbox access.
    // For a new grant or ticket, check the actor before processing input.
    const existing = !('actor' in input);
    if (!existing) {
      check(await deps.custody(ticket.actor));
      live();
    }
    if (input.action === 'session' || input.action === 'consent') {
      for (const [id, t] of this.tickets) if (t.owner.validUntil <= now()) this.tickets.delete(id);
      check(this.tickets.size < 64);
      if (input.action === 'session') {
        this.tickets.set(ticket.owner.credential,ticket);
        return { owner:ticket.owner };
      }
    }

    const wire = input.action === 'grant' ? input.wire : await deps.load();
    if (input.action === 'ready' && !wire) return {ready:false};
    check(wire);
    let expiry: number;
    try { expiry = mailboxExpiry(env,account,wire,now()); }
    catch (error) {
      if (input.action === 'ready') return {ready:false};
      throw error;
    }
    const recheck = async () => {
      check(await deps.verify(wire));
      live();
      check(expiry > now());
    };
    if (input.action === 'ready') {
      const ready = await deps.verify(wire);
      live();
      return {ready: ready && expiry > now()};
    }
    if (existing) {
      const [authorized] = await Promise.all([deps.custody(ticket.actor),recheck()]);
      check(authorized && expiry > now());
      live();
    } else await recheck();
    if (input.action === 'grant') {
      await deps.store(wire);
      this.tickets.clear();
      return {granted:true};
    }
    if (input.action === 'consent') {
      check(exact(scope,input.intent.scope));
      ticket.consent = new EmailConsent(input.intent,deps.delegationDigest(wire));
      this.tickets.set(ticket.owner.credential,ticket);
      return {reference:'home.'+account+'.'+ticket.owner.credential};
    }
    const {consent} = ticket;
    consent?.checkGrant(deps.delegationDigest(wire));
    if (input.action === 'custody') return {authorized:true};
    check(consent);
    if (input.action === 'redeem') {
      consent.redeem();
      return {owner:ticket.owner};
    }
    if (input.action === 'read' || input.action === 'write') {
      check(input.key === HOLDER_MAILBOX && exact(scope,input.scope));
      consent.checkMailbox();
    }
    const stored = (input.action === 'authorize' && input.intent.operation !== 'proof')
      ? null : checkedMailbox(await deps.read(wire),scope);
    live();
    check(expiry > now());
    if (input.action === 'authorize') {
      const issuer = emailIssuer(env.FEDERATED_CREDENTIALS_PROFILE);
      const authorization = consent.authorize(ticket.owner,scope,input.intent,issuer,expiry,stored,input.nonce);
      check(authorization.validUntil>now());
      return {authorization};
    }
    if ('proof' in input) {
      check(stored && input.proof.action.issuer===emailIssuer(env.FEDERATED_CREDENTIALS_PROFILE));
      const result = consent.release(input.action,input.proof,stored,now());
      if (input.action === 'deliver') return {proofDigest:result.proofDigest,request:stored.request,
        mailboxVersion:stored.mailboxVersion,address:stored.email};
      if (input.action === 'sign') return result;
      const limits = await privateLimits(env.HOLDER_LIMIT_KEY,stored);
      check(now() < result.validUntil);
      return {...result,limits};
    }
    if (input.action === 'read') return {mailbox:consent.view(stored)};
    check(input.action === 'write' && Number.isSafeInteger(input.revision) && input.revision >= 0);
    if (input.revision !== (stored?.revision ?? 0)) return {written:false};
    const next = checkedMailbox(input.next,scope);
    check(next && next.revision === input.revision + 1 && next.validUntil <= now() + 3_600_000);
    consent.checkMailbox(next);
    // A slow read may have crossed revocation, expiry or a custody rotation.
    check(await deps.custody(ticket.actor));
    await recheck();
    check(next.validUntil > now());
    await deps.write(wire,next);
    return {written:true};
  }
}
