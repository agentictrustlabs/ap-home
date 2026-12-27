// The browser side of "the estate pays federation services" (spec 460 §0b′): read the Home's public config, ask the
// estate's payment gate, and present what it signed — always from the person's (or the org treasury's) own agent, as
// one user operation. Nothing here holds a balance or a key; the estate's money never passes through the person.
import { ensureCsrfToken } from '../csrf';
import { createPublicClient, hashTypedData, http, type Address, type Hex } from 'viem';
import type { ClaimTicketV1 } from '@agenticprimitives/agent-naming';
import { CHAIN, DEFAULT_RPC_URL } from '../lib/chain';
import { TOWN_NAMING_ORIGIN } from '../lib/domain';
import { declareTypeCalls, executeCalls, presentRegisteredName, requestClaimTicket, type SignHash } from '../connect-client';
import {
  buildAllowanceCall, buildConfigureCall, buildDirectNameCalls, buildDirectPrepayCalls, buildEstatePayCall, encodeDeskRequest,
  commonsNameState, erc20Abi, estateCreditsAbi, federationServicesAbi, isBridged, kindHash, paymentFromWire,
  accreditedPolicy, aprim, paymentDomain, plainPaymentError, PAYMENT_TYPES, SERVICE_LABEL,
  type AccreditedBadgePolicy, type BadgeId, type CommonsNameRead, type CommonsNameState, type EstateOnChain, type EstateServicesAnswer, type EstateServicesPublic, type PaymentWire, type ServiceKind,
} from '../lib/estate-services';

let cached: Promise<EstateServicesAnswer> | null = null;
/** The Home's estate-services config, public parts only. `{ enabled: false }` when this Home has none. */
export function loadEstateServices(): Promise<EstateServicesAnswer> {
  cached ??= fetch('/connect/estate-services').then((r) => r.json() as Promise<EstateServicesAnswer>).catch(() => ({ enabled: false as const }));
  return cached;
}

type Challenge = {
  policy: AccreditedBadgePolicy; audience: string; subject: string; requestDigest: Hex;
  payment: PaymentWire; credits: Address; nonce: Hex; expiry: number;
};
export type GateAnswer =
  | { ok: true; preview?: boolean; /** the person's agent has not declared its type: do it in this operation */ declare?: true; challenge?: Challenge; rule: string; badge?: BadgeId; eligibility?: 'development-member'; left: string; amount: string; credits?: Address; payment?: PaymentWire; signature?: Hex; data?: Hex }
  | { ok: false; error: string; detail?: string; left?: string; badge?: BadgeId; need?: 'email' | 'verify' | 'demo' };

/** Ask the estate's payment gate. A preview signs nothing. */
export async function askEstateGate(token: string, body: Record<string, unknown>, at = '/connect/estate-pay'): Promise<GateAnswer> {
  const res = await fetch(at, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && b.ok) return b as GateAnswer;
  return { ok: false, error: String(b.error ?? `HTTP ${res.status}`), ...(b.detail ? { detail: String(b.detail) } : {}), ...(b.left != null ? { left: String(b.left) } : {}), ...(b.badge ? { badge: b.badge as BadgeId } : {}), ...(b.need ? { need: b.need as 'email' | 'verify' | 'demo' } : {}) };
}

// The signed transaction and the disclosure must name the same payment. The
// browser sees an opaque single-use presentation reference, never a VC.
export async function authorizedPayment(
  cfg: EstateServicesPublic, token: string, person: Address, kind: ServiceKind,
  email: string | undefined, terms: Record<string, unknown>,
): Promise<GateAnswer> {
  const rule = cfg.credits?.rules.find(r => r.kinds.includes(kind));
  // Keep the separate domain proof at the ticket endpoint. Gate terms cannot opt into email disclosure.
  const paymentTerms = { ...terms };
  delete paymentTerms.email;
  if (rule?.badge !== 'accredited') return askEstateGate(token, {
    ...paymentTerms, kind, ...(rule?.badge === 'email-verified' && email?.trim() ? { email: email.trim() } : {}),
  });
  const refusal = { ok: false, error: 'An approved, current credential is required.' } as const;
  const body = { ...paymentTerms, kind, rule: rule.id };
  const prepared = await askEstateGate(token, { ...body, prepare: true });
  if (!prepared.ok) return prepared;
  const c = prepared.challenge;
  if (!c || !cfg.gate || !cfg.credits || !rule.accredited) return refusal;
  const digest = (wire: PaymentWire) => hashTypedData({ domain: paymentDomain(cfg.coin.chainId, cfg.coin.credits),
    types: PAYMENT_TYPES, primaryType: 'Payment', message: paymentFromWire(wire) });
  if (c.credits !== cfg.coin.credits || c.subject !== 'eip155:' + cfg.coin.chainId + ':' + person.toLowerCase() ||
      c.audience !== 'eip155:' + cfg.coin.chainId + ':' + cfg.gate.toLowerCase() ||
      JSON.stringify(accreditedPolicy(c.policy)) !== JSON.stringify(accreditedPolicy(rule.accredited)) ||
      c.payment.estate !== cfg.credits.estateId || c.payment.rule !== rule.ruleHash || c.payment.kind !== kindHash(kind) ||
      c.payment.person.toLowerCase() !== person.toLowerCase() || digest(c.payment) !== c.requestDigest) return refusal;
  if (!window.confirm('Present ' + c.policy.badgeType + ' to ' + c.audience +
      ' for this ' + SERVICE_LABEL[kind] + ' payment of ' + aprim(BigInt(c.payment.amount)) + ' APrim?')) return refusal;
  const res = await fetch('/a2a/session/federated-credentials', { method: 'POST', redirect: 'manual', cache: 'no-store',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() },
    body: JSON.stringify({ action: 'approve-estate-badge', consent: true, challenge: c }),
  });
  if (!res.ok) return refusal;
  const { presentationRef } = await res.json();
  if (typeof presentationRef !== 'string' || !/^[a-zA-Z0-9_-]{22,128}$/.test(presentationRef)) return refusal;
  const response = await askEstateGate(token, { ...body, approval: { nonce: c.nonce, expiry: c.expiry, presentationRef } });
  if (!response.ok) return response;
  return response.credits === c.credits && response.payment && digest(response.payment) === c.requestDigest ? response : refusal;
}

/** A person's own operation on these cards. When it cannot be prepared the person reads one plain sentence; the raw
 *  estimation text (the reverted call) is in the runtime's log (`build_call_userop_failed`). */
const personCalls: typeof executeCalls = async (...a) => {
  const r = await executeCalls(...a);
  return r.ok ? r : { ...r, error: plainPaymentError(r.error) };
};

const ticketWire = (t: ClaimTicketV1): Record<string, string> => ({ ...t, price: t.price.toString(), expiry: t.expiry.toString() });
const pc = () => createPublicClient({ chain: CHAIN, transport: http(DEFAULT_RPC_URL) });
type Result = { ok: true; txHash?: Hex; presented: boolean } | { ok: false; error: string; uncertain?: true; txHash?: Hex };

/** A ticket for `<label>.<tld>` at the Commons desk, from this Home's naming gate (its domain and type rules apply),
 *  and the calls that go before the payment in the same operation. An agent that never declared its type declares it
 *  there: one transaction, one signature, and neither happens without the other (Ring 0 spec 466 L25). */
async function deskTicket(token: string, person: Address, label: string, tld: string, email?: string) {
  const t = await requestClaimTicket(token, { label, tld, owner: person, payer: person, desk: true, declares: true, ...(email ? { email } : {}) });
  if (!t.ok) return t;
  // Read while the next step runs; a failure is met where the calls are used.
  const first = t.declare ? declareTypeCalls(person, tld) : Promise.resolve([]);
  first.catch(() => undefined);
  return { ...t, first };
}

/** After the desk claimed it: present the name, when Commons is this chain (otherwise the bridge delivers it there). */
async function presentIfLocal(cfg: EstateServicesPublic, person: Address, signOwner: SignHash, label: string, tld: string, onStep?: (s: string) => void): Promise<boolean> {
  if (isBridged(cfg.coin)) return false;
  const p = await presentRegisteredName({ owner: person, signOwner, label, tld, onStep });
  return p.ok;
}

/**
 * The estate's payment for the person's own name, asked for once they press Claim. This Home signs the ticket and the
 * payment for it in one request (`/connect/naming-claim`). An accredited badge keeps the two steps: the person reads
 * and approves the payment's terms between them.
 */
async function payForName(input: { cfg: EstateServicesPublic; token: string; person: Address; label: string; tld: string; email?: string; domainEmail?: string; onStep?: (s: string) => void }): Promise<{ g: GateAnswer; first: ReturnType<typeof declareTypeCalls> }> {
  const { cfg, token, person, label, tld, email, domainEmail, onStep } = input;
  const rule = cfg.credits?.rules.find((r) => r.kinds.includes('naming'));
  if (rule?.badge === 'accredited') {
    onStep?.('Asking your Home for a ticket…');
    const t = await deskTicket(token, person, label, tld, domainEmail);
    if (!t.ok) return { g: { ok: false, error: t.error }, first: Promise.resolve([]) };
    onStep?.('Asking the estate to pay…');
    return { g: await authorizedPayment(cfg, token, person, 'naming', email, { ticket: ticketWire(t.ticket), ticketSignature: t.signature }), first: t.first };
  }
  onStep?.('Asking the estate to pay…');
  // Two emails, two questions: the domain rule's goes to the ticket, the badge's to the payment, and only when its rule asks.
  const g = await askEstateGate(token, {
    label, tld, owner: person, declares: true, ...(domainEmail ? { email: domainEmail } : {}),
    ...(rule?.badge === 'email-verified' && email?.trim() ? { badgeEmail: email.trim() } : {}),
  }, '/connect/naming-claim');
  return { g, first: g.ok && g.declare ? declareTypeCalls(person, tld) : Promise.resolve([]) };
}

/** The estate pays for the person's own name: ticket and gate → `EstateCredits.pay` from the person's agent. */
export async function buyNameEstatePays(input: { cfg: EstateServicesPublic; token: string; person: Address; label: string; tld: string; email?: string; domainEmail?: string; signOwner: SignHash; onStep?: (s: string) => void }): Promise<Result> {
  const { cfg, person, label, tld, signOwner, onStep } = input;
  const { g, first } = await payForName(input);
  first.catch(() => undefined); // met where the calls are used
  if (!g.ok || !g.payment || !g.signature || !g.data || !g.credits) return { ok: false, error: g.ok ? 'the gate signed nothing' : (g.detail ?? g.error) };
  onStep?.(`Claiming ${label}.${tld} — the estate pays…`);
  const r = await personCalls(person, signOwner, [...await first, buildEstatePayCall(g.credits, paymentFromWire(g.payment), g.signature, g.data)], { singleSubmission: isBridged(cfg.coin) });
  if (!r.ok) return r;
  return { ok: true, ...(r.txHash ? { txHash: r.txHash } : {}), presented: await presentIfLocal(cfg, person, signOwner, label, tld, onStep) };
}

/** The person pays for their own name with APrim they hold. */
export async function buyNameWithAprim(input: { cfg: EstateServicesPublic; token: string; person: Address; label: string; tld: string; domainEmail?: string; signOwner: SignHash; onStep?: (s: string) => void }): Promise<Result> {
  const { cfg, token, person, label, tld, signOwner, onStep } = input;
  onStep?.('Asking your Home for a ticket…');
  const t = await deskTicket(token, person, label, tld, input.domainEmail);
  if (!t.ok) return { ok: false, error: t.error };
  onStep?.(`Paying ${label}.${tld} with your APrim…`);
  const r = await personCalls(person, signOwner, [...await t.first, ...buildDirectNameCalls(cfg.coin, person, t.ticket.price, encodeDeskRequest(t.ticket, t.signature, null))], { singleSubmission: isBridged(cfg.coin) });
  if (!r.ok) return r;
  return { ok: true, ...(r.txHash ? { txHash: r.txHash } : {}), presented: await presentIfLocal(cfg, person, signOwner, label, tld, onStep) };
}

/** Prepay AI tokens or KMS for the person: the estate pays (gate), or the person from their own APrim. */
export async function prepayService(input: { cfg: EstateServicesPublic; token: string; person: Address; kind: Exclude<ServiceKind, 'naming'>; amount: bigint; amountText: string; estatePays: boolean; email?: string; signOwner: SignHash }): Promise<Result> {
  const { cfg, token, person, kind, amount, signOwner } = input;
  if (!input.estatePays) {
    const r = await personCalls(person, signOwner, buildDirectPrepayCalls(cfg.coin, kind, person, amount));
    return r.ok ? { ok: true, ...(r.txHash ? { txHash: r.txHash } : {}), presented: false } : r;
  }
  const g = await authorizedPayment(cfg, token, person, kind, input.email ?? '', { amount: input.amountText });
  if (!g.ok || !g.payment || !g.signature || !g.data || !g.credits) return { ok: false, error: g.ok ? 'the gate signed nothing' : (g.detail ?? g.error) };
  const r = await personCalls(person, signOwner, [buildEstatePayCall(g.credits, paymentFromWire(g.payment), g.signature, g.data)]);
  return r.ok ? { ok: true, ...(r.txHash ? { txHash: r.txHash } : {}), presented: false } : r;
}

// ── reads ──────────────────────────────────────────────────────────────────────────────────────────────────────
export const readAprimBalance = (cfg: EstateServicesPublic, who: Address): Promise<bigint> =>
  pc().readContract({ address: cfg.coin.coin, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
export const readPrepaid = (cfg: EstateServicesPublic, kind: ServiceKind, who: Address): Promise<bigint> =>
  pc().readContract({ address: cfg.coin.services, abi: federationServicesAbi, functionName: 'prepaid', args: [kindHash(kind), who] });
export const readAllowance = (cfg: EstateServicesPublic, treasury: Address): Promise<bigint> =>
  pc().readContract({ address: cfg.coin.coin, abi: erc20Abi, functionName: 'allowance', args: [treasury, cfg.coin.credits] });
export async function readEstateOnChain(cfg: EstateServicesPublic): Promise<EstateOnChain | null> {
  if (!cfg.credits) return null;
  const r = await pc().readContract({ address: cfg.coin.credits, abi: estateCreditsAbi, functionName: 'estates', args: [cfg.credits.estateId] });
  return { treasury: r[0], gate: r[1], dailyCap: r[2], spentToday: r[3], onlyKind: r[6] };
}

// ── the operator (the estate's treasury) ───────────────────────────────────────────────────────────────────────
/** Turn on (or change) the estate's payments: this Home's gate, a daily cap, any listed service. The estate id is the
 *  config's, which defaults to the treasury's own padded address (`estateIdOfTreasury`) — the id `configure` accepts. */
export async function configureEstate(input: { cfg: EstateServicesPublic; treasury: Address; dailyCap: bigint; signTreasury: SignHash }) {
  const { cfg } = input;
  if (!cfg.credits || !cfg.gate) return { ok: false as const, error: 'This Home has no estate or no payment gate configured.' };
  return executeCalls(input.treasury, input.signTreasury, [buildConfigureCall(cfg.coin.credits, cfg.credits.estateId, cfg.gate, input.dailyCap)]);
}

/** Set (or, with zero, revoke) how much APrim `EstateCredits` may take from the treasury in all. */
export const setEstateAllowance = (input: { cfg: EstateServicesPublic; treasury: Address; amount: bigint; signTreasury: SignHash }) =>
  executeCalls(input.treasury, input.signTreasury, [buildAllowanceCall(input.cfg.coin.coin, input.cfg.coin.credits, input.amount)]);

// ── names on Commons, read through the federated naming service ────────────────────────────────────────────────
/** The naming service that answers for Commons: the config's, else this Home's town's (which routes to the root). */
export const commonsNamingOrigin = (cfg: EstateServicesPublic): string => cfg.coin.namingUrl ?? TOWN_NAMING_ORIGIN;

/** `GET <naming>/api/name/<name>` — the root's answer for a name (ap-town apps/naming). null = could not ask. */
export async function readCommonsName(cfg: EstateServicesPublic, name: string, fetchFn: typeof fetch = fetch): Promise<CommonsNameRead | null> {
  try {
    const r = await fetchFn(`${commonsNamingOrigin(cfg)}/api/name/${encodeURIComponent(name)}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!r.ok) return null;
    const b = (await r.json()) as { status?: unknown; owner?: unknown; agent?: unknown };
    return typeof b.status === 'string' ? { status: b.status, owner: typeof b.owner === 'string' ? b.owner : null, agent: typeof b.agent === 'string' ? b.agent : null } : null;
  } catch { return null; }
}
export const commonsNameStateOf = async (cfg: EstateServicesPublic, name: string, person: Address): Promise<CommonsNameState> =>
  commonsNameState(await readCommonsName(cfg, name), person);

/** After a bridged payment: ask Commons until the name is the person's (the federation relays the message, in
 *  seconds). `true` once it is; `false` when it has not arrived in the time allowed (it may still: the page says so). */
export async function waitForCommonsName(cfg: EstateServicesPublic, name: string, person: Address, opts: { tries?: number; everyMs?: number; fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<boolean> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < (opts.tries ?? 180); i++) {
    if (commonsNameState(await readCommonsName(cfg, name, opts.fetchFn), person) === 'mine') return true;
    await sleep(opts.everyMs ?? 1000);
  }
  return false;
}
