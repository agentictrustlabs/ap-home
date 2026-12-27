// THE ESTATE'S PAYMENT GATE (spec 460 §0b′) — POST /connect/estate-pay, GET /connect/estate-services.
//
// At the moment a signed-in person pays for a federation service (a name at the Commons name desk, AI tokens or the
// shared KMS prepaid at `FederationServices`), this Home — the estate's gate — decides whether the ESTATE pays:
//   1. the session's own credential custodies the person's agent (the payment can only be presented by that agent,
//      but a login-grade session gets no signature to hold either — the same question the naming gate asks);
//   2. the rule that covers the service names a badge, and the person holds it NOW (a verified email on this Home:
//      the email facet names their agent) — checked here, every time, never remembered;
//   3. the request is exact: for a name, the claim ticket this Home's naming gate signed for the Commons desk, with
//      this person as owner; the payment's `dataHash` is `keccak256` of that very request and its `bind` the name;
//   4. the chain says the estate is configured with THIS gate, the service is listed, and the rule may still pay
//      `amount` for this person (`EstateCredits.left`) — the contract counts; there is no balance anywhere;
//      and the estate's treasury can pay it now: its APrim balance and its allowance to `EstateCredits`, read from the
//      coin itself. Either below the price is `estate_funds_spent`, said plainly, before anything is signed or built;
//   5. then it signs ONE `Payment` (EIP-712, "EstateCredits"/"1") with the estate's payment gate key.
// A preview runs 1–4 and signs nothing: the purchase card's "covers this" line.
//
// No config (`ESTATE_SERVICES_JSON` absent) → `not_configured`, and GET says `{ enabled: false }`: the feature is
// absent and the Home works as before (spec 460 §0d). The key is read from the environment and only ever used to sign;
// it is never logged, returned or echoed.
import { claimTicketDomain, CLAIM_TICKET_TYPES, namehash, type ClaimTicketV1 } from '@agenticprimitives/agent-naming';
import { importJwks } from '@agenticprimitives/connect';
import { consumedBadge, type BadgeBinding } from '../_lib/open-badge-gate';
import { createPublicClient, hashTypedData, http, keccak256, recoverTypedDataAddress, toBytes, zeroHash, type Address, type Hex } from 'viem';
import { gateAddressOf, gateSigner, type GateEnv } from '../_lib/estate-gate';
import { CHAIN, CHAIN_ID, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { readEmailFacet } from '../../src/lib/kv-indexer';
import { badgeCredential } from '../../src/lib/estate-badges';
import {
  PAYMENT_TYPES, SERVICE_KINDS, METERED_REQUEST, encodeDeskRequest, ESTATE_FUNDS_SPENT, erc20Abi, estateCreditsAbi, estateDisplayName, estateSpentLine, kindHash, nameBind,
  parseEstateServicesConfig, paymentDomain, paymentToWire, ruleFor, toAprimUnits, toPublic,
  type BadgeId, type EstateOnChain, type EstatePayment, type EstateServicesConfig, type ServiceKind,
} from '../../src/lib/estate-services';
import { whitelabel } from '../../src/whitelabel/config';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { sessionCustodies } from '../_lib/session-custody';
import { demoPersonaFor, demoPersonasEnabled } from '../_lib/demo-custody';
import { claimRefusal, commonsClaim } from '../_lib/commons-claim';
import { commonsPayment } from '../_lib/commons-payment';
import { commonsPriceOf } from '../_lib/commons-price';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors } });
export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
const PAYMENT_TTL_S = 10 * 60;
const ZERO = '0x0000000000000000000000000000000000000000';

export interface EstatePayEnv {
  AUTH_CODES: Parameters<typeof readEmailFacet>[0];
  RPC_URL?: string;
  DEMO_SSO_AUD?: string;
  ESTATE_SERVICES_JSON?: string;
  FEDERATED_PROTECTED_NAMING?: string;
  ESTATE_BADGE_GATE?: BadgeBinding;
  ESTATE_STAGE?: string;
  DEMO_PERSONAS_ENABLED?: string;
  ESTATE_PAYMENT_GATE_PRIVATE_KEY?: string;
  NAMING_GATE_PRIVATE_KEY?: string;
}

/** What the gate reads from the chain. Injected so the gate's logic is tested without a node. */
export interface EstateChain {
  estate(credits: Address, estate: Hex): Promise<EstateOnChain>;
  left(credits: Address, estate: Hex, rule: Hex, person: Address, limit: bigint): Promise<bigint>;
  listed(credits: Address, chainId: number, service: Address, kind: Hex): Promise<boolean>;
  /** What the treasury can pay through `EstateCredits` now: its allowance to the contract and its own balance. */
  funds(coin: Address, treasury: Address, credits: Address): Promise<{ allowance: bigint; balance: bigint }>;
}

export interface EstatePayDeps {
  /** The signed-in person (their agent) and whether this session's credential custodies it; null = not signed in. */
  session(request: Request, env: EstatePayEnv): Promise<{ person: Address; custodies: boolean } | null>;
  /** The agent a verified email's sign-in facet names, or null. */
  emailAgent(env: EstatePayEnv, email: string): Promise<string | null>;
  /** What a name costs on AP Commons — the Commons registrar's own answer (commons-price.ts). */
  commonsClaim: typeof commonsClaim;
  commonsPrice(o: Parameters<typeof commonsPriceOf>[0]): Promise<bigint>;
  /** Is this agent one of the Home's demo people, with demo people turned on? */
  demoPerson(env: EstatePayEnv, person: Address): boolean;
  chain(env: EstatePayEnv): EstateChain;
  now(): Date;
  nonce(): Hex;
}

export function viemEstateChain(env: { RPC_URL?: string }): EstateChain {
  const client = createPublicClient({ chain: CHAIN, transport: http(env.RPC_URL || DEFAULT_RPC_URL) });
  return {
    async estate(credits, estate) {
      const r = await client.readContract({ address: credits, abi: estateCreditsAbi, functionName: 'estates', args: [estate] });
      return { treasury: r[0], gate: r[1], dailyCap: r[2], spentToday: r[3], onlyKind: r[6] };
    },
    left: (credits, estate, rule, person, limit) => client.readContract({ address: credits, abi: estateCreditsAbi, functionName: 'left', args: [estate, rule, person, limit] }),
    listed: (credits, chainId, service, kind) => client.readContract({ address: credits, abi: estateCreditsAbi, functionName: 'listed', args: [BigInt(chainId), service, kind] }),
    async funds(coin, treasury, credits) {
      const [allowance, balance] = await Promise.all([
        client.readContract({ address: coin, abi: erc20Abi, functionName: 'allowance', args: [treasury, credits] }),
        client.readContract({ address: coin, abi: erc20Abi, functionName: 'balanceOf', args: [treasury] }),
      ]);
      return { allowance, balance };
    },
  };
}

export const defaultDeps: EstatePayDeps = {
  async session(request, env) {
    const auth = request.headers.get('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return null;
    const { jwks } = await getServer(env as never);
    const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env as never) }, env.AUTH_CODES as never);
    if (!v.ok) return null;
    const person = (v.session.sub as string).split(':').pop()!.toLowerCase() as Address;
    const custodies = await sessionCustodies(env as never, v.session, token, resolveOrigin(request, env as never), person);
    return { person, custodies };
  },
  emailAgent: async (env, email) => {
    const facet = await readEmailFacet(env.AUTH_CODES, email);
    return facet ? String(facet).split(':').pop()!.toLowerCase() : null;
  },
  commonsClaim,
  commonsPrice: (o) => commonsPriceOf(o),
  demoPerson: (env, person) => demoPersonasEnabled(env as never) && demoPersonaFor(env as never, person)?.sa?.toLowerCase() === person.toLowerCase(),
  chain: (env) => viemEstateChain(env),
  now: () => new Date(),
  nonce: () => keccak256(toBytes(`estate-pay:${Date.now()}:${crypto.randomUUID()}`)),
};

/** The config this Home runs with, or why it has none. A malformed document is an error, said — never "absent". */
function loadConfig(env: EstatePayEnv): { cfg: EstateServicesConfig | null; error?: string } {
  try { return { cfg: parseEstateServicesConfig(env.ESTATE_SERVICES_JSON, CHAIN_ID) }; }
  catch (e) { return { cfg: null, error: (e as Error).message }; }
}

/** How long one question about a payment stands by for its arrival (the page asks again after). */
export const PAYMENT_STANDS_BY_MS = 6_000;

// ── GET /connect/estate-services — what a browser needs to show (and hide) the feature ─────────────────────────
export function makeEstateServicesGet(deps: Pick<EstatePayDeps, 'commonsClaim' | 'session'> = defaultDeps, payment = commonsPayment) {
  return async ({ request, env }: { request: Request; env: unknown }): Promise<Response> => {
    const e = env as EstatePayEnv;
    const { cfg, error } = loadConfig(e);
    // Before the estate's services are configured the gate's ADDRESS is still published (public: it is what the build
    // configures EstateCredits with, and what the federation trusts on Commons). With the gate in the key vault there
    // is no other place to read it from.
    if (!cfg) {
      const gate = await gateAddressOf(e as GateEnv, 'payment');
      return json({ enabled: false, gate, namingGate: await gateAddressOf(e as GateEnv, 'naming'), ...(error ? { error: 'config_invalid', detail: error } : {}) });
    }
    // ?name=<label>.<tld>: what that name costs on AP Commons, read from the Commons registrar (the page shows it).
    const params = new URL(request.url).searchParams;
    // The public lookup returns only registry data. Limit receipt scans to
    // the signed-in custodian and to configured Commons destinations.
    if (params.has('owner') || params.has('tx') || params.has('tld')) {
      const owner = (params.get('owner') ?? '').toLowerCase() as Address;
      const tld = params.get('tld') ?? '';
      const subregistry = cfg.coin.commonsSubregistries[tld];
      if (!/^0x[0-9a-f]{40}$/.test(owner) || owner === ZERO || !Object.hasOwn(cfg.coin.commonsSubregistries, tld)
        || !subregistry) return json({ error: 'bad_request' }, 400);
      const claimOf = () => deps.commonsClaim({ subregistry, tld, owner, chainId: CHAIN_ID,
        commonsChainId: cfg.coin.commonsChainId, localRpc: e.RPC_URL }).catch(() => null);
      const tx = params.get('tx') as Hex | null;
      if (tx !== null) {
        const label = params.get('label') ?? '';
        if (!/^0x[0-9a-fA-F]{64}$/.test(tx) || !LABEL_RE.test(label) ||
          cfg.coin.commonsChainId === CHAIN_ID) return json({ error: 'bad_request' }, 400);
        const session = await deps.session(request, e).catch(() => null);
        if (!session) return json({ error: 'unauthorized' }, 401);
        if (!session.custodies || session.person.toLowerCase() !== owner) return json({ error: 'not_yours' }, 403);
        const result = await payment({ coin: cfg.coin, treasury: cfg.credits?.treasury ?? null,
          owner, tld, label, tx, localRpc: e.RPC_URL }, PAYMENT_STANDS_BY_MS).catch(() => ({ state: 'unavailable' }));
        // A payment says what happened then. Who owns the name now is the registrar's answer, read after it.
        const claim = result.state === 'claimed' ? await claimOf() : null;
        return json({ payment: result, ...(claim ? { claim } : {}) });
      }
      const claim = await claimOf();
      return claim ? json({ claim }) : json({ error: 'claim_unavailable' }, 503);
    }
    const asked = params.get('name');
    if (asked) {
      const [label, tld] = [asked.slice(0, asked.lastIndexOf('.')), asked.slice(asked.lastIndexOf('.') + 1)];
      const sub = cfg.coin.commonsSubregistries[tld];
      if (!sub || !LABEL_RE.test(label)) return json({ error: 'bad_request', detail: 'Name a label and an ending AP Commons sells here.' }, 400);
      try { return json({ name: asked, price: (await commonsPriceOf({ subregistry: sub as Address, label, commonsChainId: cfg.coin.commonsChainId, chainId: CHAIN_ID, localRpc: e.RPC_URL })).toString() }); }
      catch (err) { return json({ error: 'price_unreadable', detail: String((err as Error).message).slice(0, 200) }, 503); }
    }
    // Public by design: the federation's operator reads the naming gate, the payment gate, the treasury and the
    // estate's name here to approve the estate (spec 460). Addresses only — never a key.
    const pub = toPublic(cfg, await gateAddressOf(e as GateEnv, 'payment'), await gateAddressOf(e as GateEnv, 'naming'));
    if (e.FEDERATED_PROTECTED_NAMING && e.FEDERATED_PROTECTED_NAMING !== 'false')
      return json({ ...pub, protectedNaming: true });
    const memberNames = e.ESTATE_STAGE === 'development' && e.DEMO_PERSONAS_ENABLED === 'true'
      && cfg.credits?.rules.some(r => r.badge === 'demo-person' && r.kinds.length === 1 && r.kinds[0] === 'naming' && r.limit <= 10_000000n);
    return json(memberNames ? { ...pub, memberNames: { tld: 'me', eligibility: 'development-member' } } : pub);
  };
}
export const onRequestGet = makeEstateServicesGet();

// ── POST /connect/estate-pay ─────────────────────────────────────────────────────────────────────────────────
interface Body {
  kind?: string; rule?: string; email?: string; preview?: boolean;
  prepare?: true;
  approval?: { nonce: Hex; expiry: number; presentationRef: string };
  /** metered services: whole APrim */
  amount?: string;
  /** a name, previewed: */
  label?: string; tld?: string;
  /** a name, paid: the ticket this Home's naming gate signed for the Commons desk */
  ticket?: Record<string, string>; ticketSignature?: string;
}

function ticketFromWire(t: Record<string, string>): ClaimTicketV1 | null {
  try {
    return {
      parentNode: t.parentNode as Hex, label: String(t.label), owner: String(t.owner).toLowerCase() as Address, payer: String(t.payer).toLowerCase() as Address,
      price: BigInt(t.price!), domain: t.domain as Hex, expiry: BigInt(t.expiry!), nonce: t.nonce as Hex,
    };
  } catch { return null; }
}

export function makeEstatePay(deps: EstatePayDeps = defaultDeps) {
  return async ({ request, env }: { request: Request; env: unknown }): Promise<Response> => {
    const e = env as EstatePayEnv;
    const { cfg, error } = loadConfig(e);
    if (error) return json({ error: 'config_invalid', detail: error }, 503);
    if (!cfg || !cfg.credits) return json({ error: 'not_configured', detail: 'This Home’s estate does not pay for federation services.' }, 503);
    let gate: Awaited<ReturnType<typeof gateSigner>>;
    try { gate = await gateSigner(e as GateEnv, 'payment'); } catch (err) { return json({ error: 'gate_unavailable', detail: `This Home's gate in the estate's key vault could not be reached: ${String((err as Error).message).slice(0, 160)}` }, 503); }
    if (!gate) return json({ error: 'not_configured', detail: 'This Home has no payment gate, so its estate cannot pay for anything.' }, 503);
    const credits = cfg.credits;
    const coin = cfg.coin;

    const who = await deps.session(request, e);
    if (!who) return json({ error: 'unauthorized' }, 401);
    const person = who.person;
    if (!who.custodies) return json({ error: 'not_yours', detail: 'A payment is made by the person’s own agent. This session’s credential does not custody it.' }, 403);

    const body = (await request.json().catch(() => ({}))) as Body;
    const kind = String(body.kind ?? '') as ServiceKind;
    if (!(SERVICE_KINDS as readonly string[]).includes(kind)) return json({ error: 'bad_request', detail: `kind must be one of ${SERVICE_KINDS.join(', ')}` }, 400);
    // An opted-in estate sponsors names only through the holder's scoped
    // credential presentation. Client rule selection cannot reach a legacy gate.
    if (kind === 'naming' && e.FEDERATED_PROTECTED_NAMING && e.FEDERATED_PROTECTED_NAMING !== 'false')
      return json({ error: 'protected_naming', detail: 'Review sponsorship under Credentials.' }, 403);
    const rule = ruleFor(credits, kind, body.rule);
    if (!rule) return json({ error: 'not_covered', detail: `This estate does not pay for ${kind}.` }, 404);

    // Development-only first name. Keep the same on-chain counter, so a roster member
    // cannot claim twice. A paid request takes its suffix from the signed ticket only.
    const memberName = e.ESTATE_STAGE === 'development' && e.DEMO_PERSONAS_ENABLED === 'true'
      && kind === 'naming' && rule.badge === 'demo-person' && rule.kinds.length === 1
      && rule.limit <= 10_000000n && (body.ticket ? body.ticket.parentNode === namehash('me')
        : body.preview === true && body.tld === 'me');
    // THE BADGE, NOW. The person presents an address; the Home's own index says whose it is.
    const badge: BadgeId = rule.badge;
    if (badge === 'accredited') {
      if (!rule.accredited || !e.ESTATE_BADGE_GATE) return json({ error: 'badge_reader_unavailable' }, 503);
      if (body.email || (body.approval && (body.prepare || body.preview ||
          Object.keys(body.approval).sort().join(',') !== 'expiry,nonce,presentationRef')))
        return json({ error: 'invalid_presentation' }, 400);
    } else if (body.approval || body.prepare) return json({ error: 'unexpected_presentation' }, 400);
    if (badge === 'email-verified') {
      const email = (body.email ?? '').trim();
      if (!email) return json({ error: 'badge_required', badge, need: 'email', detail: 'Name the verified email on this Home this payment is for.' }, 402);
      const agent = await deps.emailAgent(e, email).catch(() => null);
      if (agent !== person) return json({ error: 'badge_required', badge, need: 'verify', detail: 'That is not a verified email of yours on this Home. Add it under Security, verify the code, then come back.' }, 402);
    }
    if (!memberName && badge === 'demo-person' && !deps.demoPerson(e, person)) {
      return json({ error: 'badge_required', badge, need: 'demo', detail: 'This estate pays for this for its demo people only, and only while its Home runs demo people.' }, 402);
    }

    // THE EXACT REQUEST, and what it costs.
    let amount: bigint;
    let data: Hex = METERED_REQUEST;
    let bind: Hex = zeroHash;
    let service: Address;
    let chainId: number;
    let ticketForName: ClaimTicketV1 | null = null;
    let ticketSig: Hex | null = null;
    // The paid path asks Commons whether this person's claim is unused while the estate's own chain is read below
    // (Ring 0 spec 466 L27). It is judged first, and nothing is signed before both pass.
    let unused: ReturnType<typeof claimRefusal> | null = null;
    if (kind === 'naming') {
      service = coin.desk; chainId = coin.commonsChainId;
      if (body.preview && !body.ticket) {
        const label = (body.label ?? '').trim().toLowerCase();
        const tld = (body.tld ?? '').trim().toLowerCase();
        if (!LABEL_RE.test(label) || !Object.hasOwn(coin.commonsSubregistries, tld) || !coin.commonsSubregistries[tld]) return json({ error: 'bad_request', detail: 'Name a label and an ending this estate’s Commons desk sells.' }, 400);
        const refused = await claimRefusal({ owner: person, tld, subregistry: coin.commonsSubregistries[tld] as Address,
          commonsChainId: coin.commonsChainId, chainId: CHAIN_ID, localRpc: e.RPC_URL }, deps.commonsClaim);
        if (refused) return json({ error: refused.error, detail: refused.detail }, refused.status);
        try { amount = await deps.commonsPrice({ subregistry: coin.commonsSubregistries[tld] as Address, label, commonsChainId: coin.commonsChainId, chainId: CHAIN_ID, localRpc: e.RPC_URL }); } catch (err) { return json({ error: 'bad_request', detail: String((err as Error).message).slice(0, 200) }, 400); }
      } else {
        const t = body.ticket ? ticketFromWire(body.ticket) : null;
        const sig = (body.ticketSignature ?? '') as Hex;
        if (!t || !/^0x[0-9a-fA-F]+$/.test(sig)) return json({ error: 'bad_request', detail: 'A name is paid with the claim ticket this Home signed for it.' }, 400);
        // The ticket must be one THIS Home's naming gate signed, for the Commons subregistry of its ending, naming
        // the desk as payer and THIS person as owner (the contract re-checks the owner against `bind`).
        const tld = Object.keys(coin.commonsSubregistries).find((x) => namehash(x) === t.parentNode);
        const sub = tld ? coin.commonsSubregistries[tld] : undefined;
        const namingGate = await gateAddressOf(e as GateEnv, 'naming');
        if (!tld || !sub || !namingGate) return json({ error: 'bad_ticket', detail: 'That ticket is not for a name this estate’s Commons desk sells.' }, 400);
        const signer = await recoverTypedDataAddress({ domain: claimTicketDomain(coin.commonsChainId, sub), types: CLAIM_TICKET_TYPES, primaryType: 'ClaimTicket', message: t, signature: sig }).catch(() => null);
        if (!signer || signer.toLowerCase() !== namingGate.toLowerCase()) return json({ error: 'bad_ticket', detail: 'That ticket was not signed by this Home’s naming gate.' }, 400);
        if (t.owner !== person) return json({ error: 'bad_ticket', detail: 'The estate pays for a person’s own name only.' }, 403);
        if (t.payer !== coin.desk.toLowerCase()) return json({ error: 'bad_ticket', detail: 'The ticket must name the Commons desk as its payer.' }, 400);
        if (t.expiry * 1000n <= BigInt(deps.now().getTime())) return json({ error: 'bad_ticket', detail: 'That ticket has expired; ask for a new one.' }, 400);
        // Recheck after validating the signed ticket. Eligibility may have
        // changed since the preview or since the ticket was issued.
        unused = claimRefusal({ owner: person, tld, subregistry: sub,
          commonsChainId: coin.commonsChainId, chainId: CHAIN_ID, localRpc: e.RPC_URL }, deps.commonsClaim);
        amount = t.price;
        bind = nameBind(t.parentNode, t.label);
        ticketForName = t; ticketSig = sig;
      }
    } else {
      service = coin.services; chainId = coin.chainId;
      try { amount = toAprimUnits(body.amount ?? ''); } catch { return json({ error: 'bad_request', detail: 'amount is whole APrim, e.g. "5" or "2.5".' }, 400); }
    }
    if (amount <= 0n) return json({ error: 'bad_request', detail: 'Nothing to pay.' }, 400);

    // THE CHAIN: configured with this gate, the service listed, and what the rule may still pay for this person.
    const ch = deps.chain(e);
    let onChain: EstateOnChain; let left: bigint; let listed: boolean;
    // The treasury is the one this Home declares when it declares one; a different one on chain is refused below.
    const declaredFunds = credits.treasury ? ch.funds(coin.coin, credits.treasury as Address, coin.credits) : null;
    declaredFunds?.catch(() => undefined);
    const facts = Promise.all([
      ch.estate(coin.credits, credits.estateId),
      ch.left(coin.credits, credits.estateId, rule.ruleHash, person, rule.limit),
      ch.listed(coin.credits, chainId, service, kindHash(kind)),
    ]);
    facts.catch(() => undefined);
    const refusedClaim = await unused;
    if (refusedClaim) return json({ error: refusedClaim.error, detail: refusedClaim.detail }, refusedClaim.status);
    try {
      [onChain, left, listed] = await facts;
    } catch { return json({ error: 'chain_unreadable', detail: 'The estate’s payments could not be read from the chain just now; try again in a moment.' }, 503); }
    if (onChain.treasury.toLowerCase() === ZERO || onChain.gate.toLowerCase() !== gate.address.toLowerCase()) {
      return json({ error: 'estate_not_configured', detail: 'The estate has not turned on paying for services with this Home’s gate yet.' }, 409);
    }
    if (credits.treasury && onChain.treasury.toLowerCase() !== credits.treasury.toLowerCase()) {
      return json({ error: 'estate_not_configured', detail: 'The estate on chain is configured by a different treasury than this Home declares.' }, 409);
    }
    if (onChain.onlyKind !== zeroHash && onChain.onlyKind !== kindHash(kind)) return json({ error: 'not_covered', detail: `The estate pays only one kind of service, not ${kind}.` }, 409);
    if (!listed) return json({ error: 'not_listed', detail: 'That service is not one the federation lists for estate payments.' }, 409);
    if (amount > left) return json({ error: 'over_limit', left: left.toString(), amount: amount.toString(), detail: 'The estate has paid what this rule allows for you.' }, 402);

    // THE TREASURY CAN PAY IT NOW. `EstateCredits.pay` takes the coin from the treasury under its allowance; with
    // either short the person's operation reverts at estimation. So it is refused here, in one sentence, and the
    // preview never says "covers". A read that fails refuses too: cover is never assumed.
    let funds: { allowance: bigint; balance: bigint };
    try { funds = await (declaredFunds ?? ch.funds(coin.coin, onChain.treasury, coin.credits)); }
    catch { return json({ error: 'chain_unreadable', detail: 'The estate’s payments could not be read from the chain just now; try again in a moment.' }, 503); }
    const payable = funds.allowance < funds.balance ? funds.allowance : funds.balance;
    if (amount > payable) {
      console.warn('estate_funds_short', funds.allowance.toString(), funds.balance.toString());
      return json({ error: ESTATE_FUNDS_SPENT, detail: estateSpentLine(estateDisplayName(credits, whitelabel.brand.name), kind) }, 409);
    }
    // What is left for this person is the smaller of the rule's remainder and what the treasury can still pay.
    const shown = left < payable ? left : payable;

    const check = { rule: rule.id, ...(memberName ? { eligibility: 'development-member' } : { badge }), left: shown.toString(), amount: amount.toString() };
    if (body.preview) return json({ ok: true, preview: true, ...check,
      ...(badge === 'accredited' ? { presentationRequired: true } : {}) });

    // Where a refund from the desk goes: the estate's treasury, never the person (CommonsNameDesk `refundTo`).
    if (ticketForName && ticketSig) data = encodeDeskRequest(ticketForName, ticketSig, onChain.treasury);
    const now = deps.now();
    const payment: EstatePayment = {
      estate: credits.estateId, rule: rule.ruleHash, person, limit: rule.limit, chainId: BigInt(chainId), service, kind: kindHash(kind),
      amount, dataHash: keccak256(data), bind, expiry: BigInt(Math.floor(now.getTime() / 1000) + PAYMENT_TTL_S), nonce: deps.nonce(),
    };
    if (badge === 'accredited') {
      const at = Math.floor(now.getTime() / 1000);
      // A short unsigned challenge commits to the exact payment the wallet reviews.
      // Rebuild all terms from the chain and the signed ticket on the second call.
      const expiry = body.approval?.expiry ?? Math.min(at + 30, Number(ticketForName?.expiry ?? at + 30));
      const nonce = body.approval?.nonce ?? payment.nonce;
      if (typeof nonce !== 'string' || !/^0x[0-9a-f]{64}$/.test(nonce) || nonce === zeroHash ||
          !Number.isSafeInteger(expiry) || expiry <= at || expiry > at + 30 ||
          (ticketForName && BigInt(expiry) > ticketForName.expiry)) return json({ error: 'invalid_approval' }, 400);
      payment.expiry = BigInt(expiry);
      payment.nonce = nonce;
      const question = {
        policy: rule.accredited!, subject: 'eip155:' + CHAIN_ID + ':' + person.toLowerCase(),
        audience: 'eip155:' + CHAIN_ID + ':' + gate.address.toLowerCase(),
        requestDigest: hashTypedData({ domain: paymentDomain(CHAIN_ID, coin.credits), types: PAYMENT_TYPES, primaryType: 'Payment', message: payment }),
      };
      if (body.prepare === true) return json({ ok: true, ...check, challenge: {
        ...question, payment: paymentToWire(payment), credits: coin.credits, nonce, expiry,
      } });
      if (!body.approval || !await consumedBadge(e.ESTATE_BADGE_GATE!, {
        ...question, presentationRef: body.approval.presentationRef, now: at,
      }, () => Math.floor(deps.now().getTime() / 1000), expiry))
        return json({ error: 'presentation_required', detail: 'An accredited, current badge and your approval are required.' }, 403);
    }
    const signature = await gate.signTypedData({ domain: paymentDomain(CHAIN_ID, coin.credits), types: PAYMENT_TYPES, primaryType: 'Payment', message: payment });
    if (memberName || badge === 'accredited') return json({ ok: true, ...check, credits: coin.credits, payment: paymentToWire(payment), signature, data, gate: gate.address });
    const credential = badgeCredential({ badge, issuerOrigin: resolveOrigin(request, env as never), issuerName: whitelabel.brand.name, chainId: CHAIN_ID, person, now, ttlSeconds: PAYMENT_TTL_S, checkId: crypto.randomUUID() });
    return json({ ok: true, ...check, credits: coin.credits, payment: paymentToWire(payment), signature, data, gate: gate.address, badgeCredential: credential });
  };
}
export const onRequestPost = makeEstatePay();
