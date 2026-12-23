// Spec 462. Protected names only. This private binding accepts a one-use
// presentation handle. It never receives a session, credential, PIN or mailbox.
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import type { HomeScope, Quote } from './federated-credentials.js';
import { privateCredentialService } from './private-credential-service.js';

type Home = Omit<HomeScope, 'subject'>;
type Predicate = { purpose: 'name.register'; claim: 'mailboxVerified'; audience: string; retention: 'none' };
export interface SponsorPolicy {
  payer: string;
  audience: string;
  rule: string;
  asset: string;
  recipient: string;
  registry: string;
  maxPrice: string;
  dailyLimit: string;
  subjectLimit: string;
  maxTtlMs: number;
}
interface Binding {
  quoteDigest: string;
  termsDigest: string;
  revision: string;
}
export interface SponsorReadback extends Binding {
  state: 'quoted' | 'pending' | 'settled' | 'refundable' | 'refunded' | 'disputed';
  debit?: string;
  registration?: { name: string; owner: string; registry: string; receipt: string };
  failure?: string;
  refund?: string;
}
export interface SponsorAuthorization extends Binding {
  subject: string;
  beneficiary: string;
  request: Predicate;
  price: string;
  balance: string;
  allowance: string;
  dailySpent: string;
  subjectSpent: string;
  available: boolean;
  grant: string;
  presentation: string;
  expiresAt: number;
}
interface Order extends Binding {
  scope: HomeScope;
  quote: Quote;
  policy: SponsorPolicy;
}
interface Disclosure extends Order {
  proof: string;
  request: Predicate;
}
interface Reversal extends Order { debit: string; failure: string }
interface RefundGrant extends Binding { grant: string; expiresAt: number }
export interface SponsorPorts {
  home: Home;
  policy: SponsorPolicy;
  now?: () => number;
  /** Allocate the authoritative operation, immutable quote and protected terms. */
  quote(name: string, scope: HomeScope): Promise<Quote>;
  /** Independently re-read the vault, settlement and finalized registrar evidence. */
  read(operationId: string): Promise<SponsorReadback | null>;
  /** Resolve the private handle. Verify consent, current holder and verifier grants,
   * mailbox predicate, beneficiary ownership binding, delegation and live treasury. */
  authorize(input: Disclosure): Promise<SponsorAuthorization | null>;
  /** The treasury atomically consumes the operation, presentation, current mandate
   * and budget against the expected revision. Recheck all facts at the commit. */
  settle(input: Disclosure & { authorization: SponsorAuthorization }): Promise<void>;
  authorizeRefund?(input: Reversal): Promise<RefundGrant | null>;
  /** Confirm delegated refund authority, final non-delivery and the original debit.
   * Reverse to the original payer under the same operation once, conditionally. */
  refund(input: Reversal & { authorization: RefundGrant }): Promise<void>;
}

export function quoteDigest(quote: Quote) {
  return credentialDigestOf({ type: 'ap.name.registration-quote.v1', quote });
}

export function sponsorTermsDigest(quote: Quote, home: Home, policy: SponsorPolicy) {
  return credentialDigestOf({ type: 'ap.name.sponsorship.v1', quoteDigest: quoteDigest(quote), home, policy });
}

function requireThat(value: unknown): asserts value {
  if (!value) throw Error('sponsorship_refused');
}
function exact(value: unknown, keys: string) {
  const list = keys.split(' ');
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === list.length && list.every(k => Object.hasOwn(value,k));
}
const time = (v: number) => Number.isSafeInteger(v) && v > 0;
const hash = (v: unknown): v is string => typeof v === 'string' && /^0x(?!0{64}$)[a-f0-9]{64}$/.test(v);
const address = (v: unknown): v is string => typeof v === 'string' && /^0x(?!0{40}$)[a-f0-9]{40}$/.test(v);
const chain = (caip: string) => caip.split(':')[1];
const account = (v: string) => typeof v === 'string' && /^eip155:[1-9]\d*:0x(?!0{40}$)[a-f0-9]{40}$/.test(v) &&
  Number.isSafeInteger(Number(chain(v)));
const nameValid = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(v);
const rule = (v: string) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
function units(value: string) {
  requireThat(typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value));
  const amount = BigInt(value);
  requireThat(amount < (1n << 256n));
  return amount;
}
function validateHome(home: Home, policy: SponsorPolicy) {
  requireThat(exact(home,'estate origin audience') && address(home.audience) &&
    /^[a-z][a-z0-9-]{1,62}$/.test(home.estate) && home.origin.startsWith('https://') && new URL(home.origin).origin === home.origin);
  requireThat(exact(policy,'payer audience rule asset recipient registry maxPrice dailyLimit subjectLimit maxTtlMs') &&
    [policy.payer,policy.audience,policy.asset,policy.recipient,policy.registry].every(account) &&
    chain(policy.payer) === chain(policy.asset) && policy.payer !== policy.recipient &&
    rule(policy.rule) && time(policy.maxTtlMs));
  requireThat(units(policy.maxPrice) > 0n && units(policy.dailyLimit) > 0n && units(policy.subjectLimit) > 0n);
}

function validateQuote(raw: unknown, policy: SponsorPolicy): asserts raw is Quote {
  requireThat(exact(raw,'operationId subject name price expiresAt payer beneficiary rule audience'));
  const q = raw as Quote;
  const price = units(q.price);
  requireThat(hash(q.operationId) && account(q.subject) && nameValid(q.name) && q.payer === policy.payer &&
    account(q.beneficiary) && chain(q.beneficiary) === chain(policy.registry) && time(q.expiresAt) &&
    q.audience === policy.audience && q.rule === policy.rule && price > 0n &&
    [policy.maxPrice,policy.subjectLimit,policy.dailyLimit].every(limit => price <= units(limit)));
}

function sameOrder(a: Binding, b: Binding) {
  return a.revision === b.revision && a.quoteDigest === b.quoteDigest && a.termsDigest === b.termsDigest;
}
function available(quote: Quote, policy: SponsorPolicy, at: number) {
  return time(at) && quote.expiresAt > at && quote.expiresAt - at <= policy.maxTtlMs;
}
function verifyAuthorization(
  auth: SponsorAuthorization | null, order: Disclosure, at: number,
): asserts auth is SponsorAuthorization {
  const { quote, policy, request } = order;
  requireThat(auth && exact(auth,
    'quoteDigest termsDigest revision subject beneficiary request price balance allowance dailySpent subjectSpent available grant presentation expiresAt') &&
    sameOrder(auth,order) && auth.subject === quote.subject && auth.beneficiary === quote.beneficiary &&
    exact(auth.request,'purpose claim audience retention') && auth.request.claim === request.claim &&
    auth.request.audience === request.audience && auth.request.purpose === request.purpose &&
    auth.request.retention === request.retention && auth.available === true && auth.price === quote.price &&
    hash(auth.grant) && hash(auth.presentation) && time(auth.expiresAt) && auth.expiresAt > at &&
    available(quote,policy,at));
  const price = units(quote.price);
  requireThat(units(auth.balance) >= price && units(auth.allowance) >= price &&
    units(auth.dailySpent) + price <= units(policy.dailyLimit) &&
    units(auth.subjectSpent) + price <= units(policy.subjectLimit));
}

export function createFederatedSponsor(ports: SponsorPorts) {
  const home = structuredClone(ports.home), policy = structuredClone(ports.policy);
  const now = ports.now ?? Date.now;
  validateHome(home,policy);

  async function read(quote: Quote) {
    const record = structuredClone(await ports.read(quote.operationId));
    requireThat(record && hash(record.revision) && record.quoteDigest === quoteDigest(quote) &&
      record.termsDigest === sponsorTermsDigest(quote,home,policy));
    const fields = 'state quoteDigest termsDigest revision';
    switch (record.state) {
      case 'quoted':
        requireThat(exact(record,fields));
        break;
      case 'pending':
      case 'disputed':
        requireThat(exact(record,fields) || (exact(record,fields+' debit') && hash(record.debit)));
        break;
      case 'settled': {
        const r = record.registration;
        requireThat(exact(record,fields+' debit registration') && hash(record.debit) &&
          r && exact(r,'name owner registry receipt') && hash(r.receipt) &&
          r.name === quote.name && r.owner === quote.beneficiary && r.registry === policy.registry);
        break;
      }
      case 'refundable':
      case 'refunded':
        requireThat(hash(record.debit) && hash(record.failure) && (record.state === 'refunded'
          ? exact(record,fields+' debit failure refund') && hash(record.refund)
          : exact(record,fields+' debit failure')));
        break;
      default: throw Error('sponsorship_unknown');
    }
    return record;
  }

  function order(quote: Quote, record: SponsorReadback): Order {
    return {
      scope:{ ...home,subject:quote.subject }, quote, policy,
      quoteDigest:record.quoteDigest,termsDigest:record.termsDigest,revision:record.revision,
    };
  }

  return privateCredentialService('sponsor', async (path,body) => {
    if (path === '/quote') {
      const { name } = body;
      const scope = body.scope as HomeScope;
      requireThat(exact(body,'name scope') && nameValid(name) && exact(scope,'subject estate audience origin') &&
        scope.estate === home.estate && scope.origin === home.origin && scope.audience === home.audience && account(scope.subject));
      const quote = structuredClone(await ports.quote(name,structuredClone(scope)));
      validateQuote(quote,policy);
      requireThat(quote.subject === scope.subject && quote.name === name);
      const record = await read(quote);
      requireThat(record.state === 'quoted' && available(quote,policy,now()));
      return quote;
    }
    const { quote, proof } = body;
    requireThat(path === '/settle' || path === '/reconcile');
    if (path === '/settle') requireThat(exact(body,'quote proof') &&
      typeof proof === 'string' && /^[a-zA-Z0-9_-]{22,128}$/.test(proof));
    else requireThat(exact(body,'quote'));
    validateQuote(quote,policy);
    let record = await read(quote);
    if (path === '/settle' && record.state === 'quoted') {
      requireThat(available(quote,policy,now()) && typeof proof === 'string');
      const disclosure: Disclosure = {
        ...order(quote,record),proof,
        request:{ purpose:'name.register',claim:'mailboxVerified',retention:'none',audience:quote.audience },
      };
      const authorization = structuredClone(await ports.authorize(structuredClone(disclosure)));
      verifyAuthorization(authorization,disclosure,now());
      // Only this branch can initiate payment. A retry after a timeout loads
      // the authoritative order and cannot create a second operation ID.
      await ports.settle(structuredClone({ ...disclosure,authorization }));
      record = await read(quote);
    }
    // A delay, outage, or missing receipt is never a reason to issue a refund.
    // Only a confirmed, terminal registrar failure against a known debit qualifies.
    if (path === '/reconcile' && record.state === 'refundable') {
      requireThat(ports.authorizeRefund && record.debit && record.failure);
      const reversal: Reversal = { ...order(quote,record),debit:record.debit,failure:record.failure };
      const authorization = structuredClone(await ports.authorizeRefund(structuredClone(reversal)));
      const at = now();
      requireThat(authorization && exact(authorization,'quoteDigest termsDigest revision grant expiresAt') &&
        sameOrder(authorization,reversal) && hash(authorization.grant) && time(at) &&
        time(authorization.expiresAt) && authorization.expiresAt > at);
      await ports.refund(structuredClone({ ...reversal,authorization }));
      record = await read(quote);
      requireThat(['refundable','refunded','pending','disputed'].includes(record.state) && record.debit === reversal.debit &&
        (!record.failure || record.failure === reversal.failure));
    }
    // Home's public purchase contract keeps the refund evidence private.
    const state = record.state === 'settled' ? 'settled' :
      record.state === 'refunded' || record.state === 'disputed' ? 'disputed' : 'pending';
    return { state, operationId:quote.operationId };
  });
}
