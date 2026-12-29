// Private holder Worker. No public routes, session forwarding, local signing material,
// model inputs or ambient authority. Every operation reauthorizes its exact intent.
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { jcsCanonicalize } from '@agenticprimitives/types';
import type { Connection, HomeScope, Offer, Quote } from './federated-credentials.js';
import { quoteDigest } from './federated-sponsor.js';
import { privateCredentialService } from './private-credential-service.js';

// A different Worker or the owner's Durable Object checks each upper bound
// against its own clock. Reserve a second at issuance while retaining the
// original limits and all expiry checks on the receiving side.
export const HOLDER_CLOCK_MARGIN_MS = 1_000;
export const HOLDER_MAILBOX = 'credential.federated:mailbox';
export interface HolderMailbox extends Connection {
  type: 'ap.federated-mailbox.v1';
  scope: HomeScope;
  revision: number;
  email: string;
  validUntil: number;
}
// Only a new open can compare its approved destination with the previous
// record. The owner object never returns the stored address to the holder.
export type MailboxView = Omit<HolderMailbox,'email'> & { matchesAddress:boolean };
export type HolderPrincipal = Omit<HomeScope, 'audience'> & {
  credential: string; role: 'custody-grade'; validUntil: number;
};
type IssuerAction = {
  operation: 'send' | 'confirm' | 'resume' | 'offer' | 'receipt' | 'registered' | 'enrol' | 'member';
  purpose: 'email.connect' | 'name.register' | 'estate.member'; issuer: string;
  challenge?: string; reference?: string;
};
type Predicate = { purpose: 'name.register'; claim: 'mailboxVerified'; audience: string; retention: 'none' };
type Binding = HomeScope & { validUntil: number } & (Connection | {
  operationId: string; quoteDigest: string; name: string; request: string; holder: string;
} | {
  // The estate's attestation that the subject is its member (spec 465 §4).
  operationId: string; request: string; holder: string;
});
/** One membership per agent and estate. Every layer recomputes it. */
export const memberOperation = (scope: Pick<HomeScope, 'subject' | 'estate' | 'origin'>) =>
  credentialDigestOf({ type: 'estate.member.v1', subject: scope.subject, estate: scope.estate, origin: scope.origin });
export interface HolderAuthorization {
  decision: 'match';
  intentDigest: string;
  delegationDigest: string;
  consentDigest: string;
  validUntil: number;
}
export interface HolderProofRequest {
  action: IssuerAction;
  binding: Binding;
  authorization: HolderAuthorization;
  nonce: string;
  expiresAt: number;
}
type Policy = { badgeType: string; definitionDigest: string; policyDigest: string; rootDigest: string };
type Payment = Record<'estate' | 'rule' | 'person' | 'limit' | 'chainId' | 'service' | 'kind' | 'amount' |
  'dataHash' | 'bind' | 'expiry' | 'nonce', string>;
export interface HolderBadgeChallenge {
  subject: string; audience: string; policy: Policy; requestDigest: string;
  credits: string; payment: Payment; nonce: string; expiry: number;
}
export type HolderIntent = { scope: HomeScope } & (
  | { operation: 'open'; email: string; previous?: Connection }
  | { operation: 'mailbox-status'; connection: Connection }
  | { operation: 'proof'; action: IssuerAction; connection: Connection }
  | { operation: 'proof'; action: IssuerAction; operationId: string }
  | { operation: 'authorize' | 'present'; quote: Quote; request: Predicate }
  | { operation: 'approve-badge'; challenge: HolderBadgeChallenge; purpose: 'estate.pay'; consent: true }
);
export interface FederatedHolderConfig {
  scope: Omit<HomeScope, 'subject'>;
  /** `EstateMember` is the naming issuer's second type: the same account or absent. */
  issuers: { EmailVerified: string; NameRegistered?: string; EstateMember?: string };
  /** Unix milliseconds. The estate payment challenge alone uses Unix seconds. */
  now(): number;
  verifySession(session: string): Promise<HolderPrincipal | null>;
  hasCustody(principal: HolderPrincipal): Promise<boolean>;
  /** Verify current scoped authority, exact consent and cost. Return the commitment
   * credentialDigestOf(intent) and references to the private evidence. */
  authorize(principal: HolderPrincipal, intent: HolderIntent, nonce?: string): Promise<HolderAuthorization | null>;
  vault: {
    read(scope: HomeScope, key: typeof HOLDER_MAILBOX, principal: HolderPrincipal): Promise<HolderMailbox | MailboxView | null>;
    /** Insert only at revision zero. Serialize by holder and key. Errors must throw. */
    compareAndSet(scope: HomeScope, key: typeof HOLDER_MAILBOX, revision: number, next: HolderMailbox, principal: HolderPrincipal): Promise<boolean>;
  };
  /** External custodian signs only this operation, never an arbitrary caller digest.
   * Independent local verification is non-consuming. The issuer consumes the proof. */
  sign(request: HolderProofRequest): Promise<string>;
  verify(proof: string, request: HolderProofRequest): Promise<boolean>;
  /** A name the person already owns (ap-federation spec 464). The Home recorded
   * where the chain holds the registration. Both ids are digests of those
   * public coordinates, so nothing is quoted, paid or sponsored on this path.
   * An installation has this port or `naming`, never both. */
  enrolment?: {
    read(scope: HomeScope, operationId: string, principal: HolderPrincipal): Promise<{
      name: string; quoteDigest: string; holder: string; validUntil: number;
    } | null>;
  };
  /** The handle the Home saved for this membership before its first proof
   * (spec 465 §4). There is no name, quote or payment on this path. */
  membership?: {
    read(scope: HomeScope, operationId: string, principal: HolderPrincipal): Promise<{
      holder: string; validUntil: number;
    } | null>;
  };
  naming?: {
    readQuote(scope: HomeScope, operationId: string): Promise<{
      quote: Quote; state: 'quoted' | 'settled'; holder: string; validUntil: number;
    } | null>;
    verifyGrant(scope: HomeScope, quote: Quote, request: Predicate): Promise<boolean>;
    verifyHeld(scope: HomeScope, offer: Offer): Promise<boolean>;
    present(input: { scope: HomeScope; quote: Quote; request: Predicate; offer: Offer; authorization: HolderAuthorization; expiresAt: number }): Promise<string>;
  };
  badge?: {
    audience: string; credits: string; policy: Policy;
    /** Recompute the EIP-712 payment on the pinned Home chain using Home's EstateCredits domain and Payment types. */
    paymentDigest(payment: Payment, credits: string): string;
    verifyGrant(scope: HomeScope, challenge: HolderBadgeChallenge): Promise<boolean>;
    approve(input: { scope: HomeScope; challenge: HolderBadgeChallenge; authorization: HolderAuthorization; expiresAt: number }): Promise<{
      presentationRef: string; requestDigest: string;
    }>;
  };
}

type Body = Record<string, unknown>;
const scopeKeys = ['subject', 'estate', 'origin', 'audience'];
const exact = (x: unknown, keys: string[]): x is Body => !!x && typeof x === 'object' && !Array.isArray(x) &&
  Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
const same = (a: unknown, b: unknown) => jcsCanonicalize(a) === jcsCanonicalize(b);
const word = (x: unknown, max = 16384): x is string => typeof x === 'string' && x.length > 0 && x.length <= max && !/[\s\p{Cc}]/u.test(x);
const opaque = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{22,128}$/.test(x);
const hash = (x: unknown): x is string => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x) && !/^0x0+$/.test(x);
const address = (x: unknown): x is string => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x) && !/^0x0+$/.test(x);
const account = (x: unknown): x is string => typeof x === 'string' && /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(x) &&
  Number.isSafeInteger(Number(x.split(':')[1])) && !/:0x0+$/.test(x);
const number = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const amount = (x: unknown, bits = 256): x is string => typeof x === 'string' && /^[1-9][0-9]{0,77}$/.test(x) && BigInt(x) < (1n << BigInt(bits));
const emailAddress = (x: unknown): x is string => word(x, 254) && /^[^@<>,;:\\"()\[\]]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(x);
function requireThat(condition: unknown): asserts condition {
  if (!condition) throw Error('holder_refused');
}
function connection(x: unknown): x is Connection {
  return exact(x, ['holder', 'request', 'mailboxVersion']) && opaque(x.holder) && opaque(x.request) &&
    opaque(x.mailboxVersion) && new Set([x.holder, x.request, x.mailboxVersion]).size === 3;
}
function refs({ holder, request, mailboxVersion }: Connection) {
  const c = { holder, request, mailboxVersion };
  requireThat(connection(c));
  return c;
}
async function mailbox(vault: FederatedHolderConfig['vault'], scope: HomeScope, principal: HolderPrincipal) {
  const current = await vault.read(structuredClone(scope), HOLDER_MAILBOX, structuredClone(principal));
  return current && 'matchesAddress' in current ? checkedMailboxView(current,scope) : checkedMailbox(current, scope);
}
function matchesAddress(mailbox:HolderMailbox|MailboxView,email:string) {
  return 'matchesAddress' in mailbox ? mailbox.matchesAddress : mailbox.email===email;
}
export function checkedMailboxView(current:MailboxView | HolderMailbox | null,scope:HomeScope):MailboxView|null {
  if (current===null) return null;
  requireThat('matchesAddress' in current && typeof current.matchesAddress==='boolean' &&
    exact(current,['type','scope','revision','matchesAddress','validUntil','holder','request','mailboxVersion']) &&
    current.type==='ap.federated-mailbox.v1' && same(current.scope,scope) && number(current.revision) && number(current.validUntil));
  refs(current);
  return current;
}
export function checkedMailbox(current: HolderMailbox | null, scope: HomeScope) {
  if (current === null) return null;
  requireThat(exact(current, ['type', 'scope', 'revision', 'email', 'validUntil', 'holder', 'request', 'mailboxVersion']) &&
    current.type === 'ap.federated-mailbox.v1' && same(current.scope, scope) && number(current.revision) &&
    emailAddress(current.email) && number(current.validUntil));
  refs(current);
  return current;
}
function quoteFor(q: unknown, subject: string): q is Quote {
  return exact(q, ['subject', 'operationId', 'payer', 'beneficiary', 'rule', 'audience', 'price', 'expiresAt', 'name']) &&
    hash(q.operationId) && q.subject === subject && account(q.payer) && account(q.beneficiary) && account(q.audience) &&
    word(q.rule) && /^[A-Za-z0-9_.:-]{1,128}$/.test(q.rule) && amount(q.price) && number(q.expiresAt) &&
    word(q.name) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(q.name);
}
export function issuerIntent(scope: HomeScope, cmd: Body, issuers: Partial<FederatedHolderConfig['issuers']>): HolderIntent & { operation: 'proof' } {
  const { operation, purpose } = cmd;
  const keys = [...scopeKeys, 'operation', 'purpose'];
  if (purpose === 'email.connect') {
    requireThat(issuers.EmailVerified);
    const action: IssuerAction = { issuer: issuers.EmailVerified, purpose, operation: 'send' };
    if (operation === 'confirm' || operation === 'resume') {
      requireThat(opaque(cmd.challenge));
      keys.push('challenge');
      action.operation = operation;
      action.challenge = cmd.challenge;
    } else if (operation === 'receipt' || operation === 'offer') {
      requireThat(opaque(cmd.reference));
      keys.push('reference');
      action.operation = operation;
      action.reference = cmd.reference;
    } else requireThat(operation === 'send');
    requireThat(exact(cmd, [...keys, 'connection']) && connection(cmd.connection));
    return { scope, operation: 'proof', action, connection: cmd.connection };
  }
  if (purpose === 'estate.member') {
    // The operation is a function of the scope. A caller's value is only compared.
    requireThat(issuers.EstateMember && (operation === 'member' || operation === 'offer') &&
      exact(cmd, [...keys, 'operationId', 'reference']) && hash(cmd.operationId) &&
      cmd.operationId === memberOperation(scope) && opaque(cmd.reference) &&
      (operation === 'offer' ? cmd.reference !== cmd.operationId && cmd.reference.startsWith('b') : cmd.reference === cmd.operationId));
    return { scope, operation: 'proof', operationId: cmd.operationId,
      action: { issuer: issuers.EstateMember, purpose, operation, reference: cmd.reference } };
  }
  requireThat(issuers.NameRegistered && purpose === 'name.register' &&
    (operation === 'registered' || operation === 'offer' || operation === 'enrol') &&
    exact(cmd, [...keys, 'operationId', 'reference']) && hash(cmd.operationId) && opaque(cmd.reference) &&
    (operation === 'offer' || cmd.reference === cmd.operationId));
  return { scope, operation: 'proof', operationId: cmd.operationId,
    action: { issuer: issuers.NameRegistered, purpose, operation, reference: cmd.reference } };
}

function badgeChallenge(badge: NonNullable<FederatedHolderConfig['badge']>, input: unknown, subject: string, now: number) {
  requireThat(exact(input, ['subject', 'audience', 'policy', 'requestDigest', 'credits', 'payment', 'nonce', 'expiry']));
  const c = input as unknown as HolderBadgeChallenge;
  const { policy, payment: p } = c;
  requireThat(c.subject === subject && account(c.audience) && c.audience === badge.audience &&
    c.audience.split(':')[1] === subject.split(':')[1] && hash(c.requestDigest) && hash(c.nonce) &&
    address(c.credits) && c.credits.toLowerCase() === badge.credits.toLowerCase() &&
    number(c.expiry) && c.expiry * 1000 > now && c.expiry * 1000 <= now + 30_000 &&
    exact(policy, ['badgeType', 'definitionDigest', 'policyDigest', 'rootDigest']) && same(policy, badge.policy) &&
    word(policy.badgeType, 256) && [policy.definitionDigest, policy.policyDigest, policy.rootDigest].every(hash));
  requireThat(exact(p, ['estate', 'rule', 'person', 'limit', 'chainId', 'service', 'kind', 'amount', 'dataHash', 'bind', 'expiry', 'nonce']) &&
    [p.estate, p.rule, p.kind, p.dataHash].every(hash) && typeof p.bind === 'string' && /^0x[a-f0-9]{64}$/.test(p.bind) &&
    address(p.person) && p.person.toLowerCase() === subject.split(':')[2] && address(p.service) &&
    amount(p.limit) && amount(p.amount) && BigInt(p.amount) <= BigInt(p.limit) && amount(p.chainId, 64) &&
    p.expiry === String(c.expiry) && p.nonce === c.nonce && badge.paymentDigest(structuredClone(p), c.credits) === c.requestDigest);
  return c;
}

export function createFederatedHolderBinding(config: FederatedHolderConfig) {
  const { scope: target, issuers } = structuredClone({ scope: config.scope, issuers: config.issuers });
  const { vault, naming, enrolment, membership, badge } = config;
  requireThat(exact(target, ['estate', 'origin', 'audience']) && word(target.estate) && /^[a-z][a-z0-9-]{1,62}$/.test(target.estate) &&
    word(target.origin) && target.origin.startsWith('https://') && new URL(target.origin).origin === target.origin &&
    [target.audience, issuers.EmailVerified].every(addr => address(addr) && addr === addr.toLowerCase()) &&
    !(naming && enrolment) &&
    (issuers.NameRegistered === undefined ? !naming && !enrolment :
      address(issuers.NameRegistered) && issuers.NameRegistered === issuers.NameRegistered.toLowerCase() &&
      issuers.EmailVerified !== issuers.NameRegistered) &&
    // Membership is attested through the naming issuer or not at all.
    (issuers.EstateMember === undefined ? !membership :
      !!membership && issuers.NameRegistered !== undefined && issuers.EstateMember === issuers.NameRegistered));
  const now = () => {
    const at = config.now();
    requireThat(number(at));
    return at;
  };

  return privateCredentialService('holder', async (path, body) => {
    const { session } = body;
    const claimed = path === '/approve-badge' ? body.identity : body.scope;
    requireThat(word(session) && claimed && typeof claimed === 'object' && !Array.isArray(claimed));
    const principal = await config.verifySession(session);
    requireThat(principal && exact(principal, ['subject', 'estate', 'origin', 'role', 'credential', 'validUntil']) &&
      principal.role === 'custody-grade' && account(principal.subject) && word(principal.credential) && principal.credential !== session &&
      principal.estate === target.estate && principal.origin === target.origin && number(principal.validUntil) && principal.validUntil > now());
    const { subject, estate, origin } = principal;
    const scope: HomeScope = { subject, estate, origin, audience: target.audience };
    const cmd = claimed as Body;
    requireThat(cmd.subject === subject && cmd.estate === estate && cmd.origin === origin &&
      (path === '/approve-badge' ? exact(cmd, ['subject', 'estate', 'origin']) :
        cmd.audience === scope.audience && (path === '/proof' || exact(cmd, scopeKeys))));
    requireThat(await config.hasCustody(structuredClone(principal)) === true && principal.validUntil > now());
    const authorize = async (intent: HolderIntent, nonce?: string) => {
      const grant = await config.authorize(structuredClone(principal), structuredClone(intent), nonce);
      requireThat(grant && exact(grant, ['decision', 'intentDigest', 'delegationDigest', 'consentDigest', 'validUntil']) &&
        grant.decision === 'match' && hash(grant.delegationDigest) && hash(grant.consentDigest) &&
        grant.intentDigest === credentialDigestOf(intent) && number(grant.validUntil));
      const expiry = (...limits: number[]) => Math.min(principal.validUntil, grant.validUntil, now() + 30_000, ...limits);
      const fresh = () => requireThat(Math.min(principal.validUntil, grant.validUntil) > now());
      fresh();
      return { grant, fresh, expiry };
    };

    if (path === '/mailbox-status') {
      requireThat(exact(body, ['session', 'scope', 'connection']) && connection(body.connection));
      const { fresh } = await authorize({ scope, operation: 'mailbox-status', connection: body.connection });
      const current = await mailbox(vault, scope, principal);
      fresh();
      // This is the same binding required to produce any issuer proof. A
      // purged or superseded version can no longer authorize an offer read.
      return { restartable: !current || current.validUntil <= now() || !same(refs(current), body.connection) };
    }
    if (path === '/open') {
      const { email, previous } = body;
      requireThat(exact(body, ['session', 'email', 'scope', ...(previous === undefined ? [] : ['previous'])]) &&
        emailAddress(email) && (previous === undefined || connection(previous)));
      const { fresh } = await authorize({ scope, operation: 'open', email, ...(previous ? { previous } : {}) });
      const current = await mailbox(vault, scope, principal);
      fresh();
      if (previous && current && current.validUntil > now()) {
        // A concurrent/retried restart can reuse its new binding. It cannot
        // replace an active request or change a different tab's new mailbox.
        requireThat(!same(refs(current), previous) && matchesAddress(current,email));
        return refs(current);
      }
      if (current && matchesAddress(current,email) && current.validUntil > now()) return refs(current);
      const revision = current?.revision ?? 0;
      const next: HolderMailbox = { type: 'ap.federated-mailbox.v1', revision: revision + 1, scope, email,
        request: crypto.randomUUID(), holder: crypto.randomUUID(), mailboxVersion: crypto.randomUUID(), validUntil: now() + 3_600_000 - HOLDER_CLOCK_MARGIN_MS };
      requireThat(number(next.revision));
      const written = await vault.compareAndSet(structuredClone(scope), HOLDER_MAILBOX, revision, structuredClone(next), structuredClone(principal));
      if (written === true) {
        fresh();
        return refs(next);
      }
      requireThat(written === false);
      // A concurrent identical open may have won. Never clobber a different mailbox.
      const winner = await mailbox(vault, scope, principal);
      fresh();
      requireThat(winner && winner.revision > revision && matchesAddress(winner,email) && winner.validUntil > now());
      return refs(winner);
    }

    if (path === '/proof') {
      requireThat(exact(body, ['session', 'scope']));
      const intent = issuerIntent(scope, cmd, issuers);
      const nonce = crypto.randomUUID();
      const { grant, fresh, expiry } = await authorize(intent, nonce);
      let binding: Binding;
      if ('connection' in intent) {
        const current = await mailbox(vault, scope, principal);
        requireThat(current && same(refs(current), intent.connection));
        binding = { ...scope, ...refs(current), validUntil: current.validUntil };
      } else {
        const { operationId } = intent;
        if (intent.action.purpose === 'estate.member') {
          requireThat(membership && operationId === memberOperation(scope));
          const held = await membership.read(structuredClone(scope), operationId, structuredClone(principal));
          requireThat(held && exact(held, ['holder', 'validUntil']) && opaque(held.holder) &&
            held.holder !== operationId && number(held.validUntil));
          binding = { ...scope, operationId, request: operationId, holder: held.holder, validUntil: held.validUntil };
        } else if (enrolment) {
          const held = await enrolment.read(structuredClone(scope), operationId, structuredClone(principal));
          requireThat(held && exact(held, ['name', 'quoteDigest', 'holder', 'validUntil']) &&
            typeof held.name === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(held.name) &&
            hash(held.quoteDigest) && opaque(held.holder) && held.holder !== operationId && number(held.validUntil));
          binding = { ...scope, operationId, request: operationId, name: held.name, quoteDigest: held.quoteDigest,
            holder: held.holder, validUntil: held.validUntil };
        } else {
        requireThat(intent.action.operation !== 'enrol');
        const settled = await naming?.readQuote(structuredClone(scope), operationId);
        requireThat(settled && settled.state === 'settled' && quoteFor(settled.quote, subject) &&
          settled.quote.operationId === operationId && opaque(settled.holder) && number(settled.validUntil));
        binding = { ...scope, operationId, request: operationId, name: settled.quote.name, quoteDigest: quoteDigest(settled.quote),
          holder: settled.holder, validUntil: settled.validUntil };
        }
      }
      fresh();
      const expiresAt = expiry(binding.validUntil);
      requireThat(expiresAt > now());
      const request = { action: intent.action, binding, authorization: grant, expiresAt, nonce };
      const proof = await config.sign(structuredClone(request));
      requireThat(word(proof) && proof !== session && proof !== principal.credential &&
        await config.verify(proof, structuredClone(request)) === true && expiresAt > now());
      return { proof };
    }

    if (path === '/authorize' || path === '/present') {
      const operation = path === '/authorize' ? 'authorize' : 'present';
      const { quote, offer } = body;
      requireThat(naming && exact(body, ['session', 'scope', 'quote', 'request', ...(operation === 'present' ? ['offer'] : [])]) &&
        quoteFor(quote, subject) && quote.expiresAt > now());
      const request: Predicate = { purpose: 'name.register', claim: 'mailboxVerified', audience: quote.audience, retention: 'none' };
      requireThat(same(body.request, request));
      const { grant, fresh, expiry } = await authorize({ scope, operation, request, quote });
      const stored = await naming.readQuote(structuredClone(scope), quote.operationId);
      requireThat(stored && stored.state === 'quoted' && same(stored.quote, quote) && opaque(stored.holder) &&
        number(stored.validUntil) && stored.validUntil > now() && await naming.verifyGrant(
          structuredClone(scope), structuredClone(quote), structuredClone(request)) === true);
      const check = () => { fresh(); requireThat(Math.min(stored.validUntil, quote.expiresAt) > now()); };
      check();
      if (operation === 'authorize') return { authorized: true };
      requireThat(exact(offer, ['type', 'credential', 'format']) && offer.type === 'EmailVerified' && offer.format === 'vc+jwt' &&
        word(offer.credential, 48_000));
      const held: Offer = { type: offer.type, format: offer.format, credential: offer.credential };
      requireThat(await naming.verifyHeld(structuredClone(scope), structuredClone(held)) === true);
      check();
      const expiresAt = expiry(stored.validUntil, quote.expiresAt);
      const proof = await naming.present(structuredClone({ scope, quote, request, offer: held, authorization: grant, expiresAt }));
      requireThat(expiresAt > now() && opaque(proof) && proof !== held.credential && proof !== session && proof !== principal.credential);
      return { proof };
    }

    requireThat(path === '/approve-badge' && badge && exact(body, ['session', 'identity', 'challenge', 'purpose', 'consent']) &&
      body.purpose === 'estate.pay' && body.consent === true);
    const challenge = badgeChallenge(badge, body.challenge, subject, now());
    const { grant, fresh, expiry } = await authorize({ scope, operation: 'approve-badge', challenge, purpose: 'estate.pay', consent: true });
    requireThat(await badge.verifyGrant(structuredClone(scope), structuredClone(challenge)) === true);
    fresh();
    requireThat(challenge.expiry * 1000 > now());
    const expiresAt = expiry(challenge.expiry * 1000);
    const { presentationRef, requestDigest } = await badge.approve(structuredClone({ scope, challenge, authorization: grant, expiresAt }));
    requireThat(expiresAt > now() && opaque(presentationRef) && presentationRef !== session &&
      presentationRef !== principal.credential && requestDigest === challenge.requestDigest);
    return { presentationRef, requestDigest };
  });
}
