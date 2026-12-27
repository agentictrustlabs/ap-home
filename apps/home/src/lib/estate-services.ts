// THE ESTATE PAYS FEDERATION SERVICES, AT THE MOMENT OF PAYING (spec 460 §0b′) — the data, the shapes and the calls.
//
// What this is: the federation runs services an estate's people use (a name at the Commons name desk; AI tokens and
// the shared KMS prepaid at `FederationServices`), all paid in APrim. An estate may pay for its people. Nobody ever
// HOLDS credit: there is no balance to collect, move or sell. When a signed-in person pays for a service, this Home
// (the estate's payment gate) checks the person holds the rule's badge NOW, reads what the rule may still pay for
// them on chain (`EstateCredits.left`), and signs ONE `Payment` — this person, this service, this amount, this exact
// request (`dataHash`). The person's own agent presents it to `EstateCredits.pay`; the estate's treasury pays the
// service directly. APrim never passes through the person.
//
// SELF-SOVEREIGNTY (spec 460 §0d): all of this is CONFIGURATION, read as data. A Home whose environment carries no
// `ESTATE_SERVICES_JSON` has no such feature at all — `parseEstateServicesConfig(undefined)` is `null` and every
// surface that reads it hides — and works exactly as it did before. A document that IS present but wrong is an
// error said once (ADR-0013: no silent fallbacks), never "probably meant nothing".
//
// The document (also the shape of the estate declaration's optional block; see docs/examples):
//
//   {
//     "federation": { "coin": { "chainId": 34348, "commonsChainId": 34348, "coin": "0x…", "credits": "0x…",
//                               "services": "0x…", "desk": "0x…", "bridge": "0x…",
//                               "commonsSubregistries": { "me": "0x…" } } },
//     "credits": { "estateName": "Front Range Faith", "treasury": "0x…",
//                  "dailyCap": "1000",
//                  "rules": [{ "id": "email-verified", "badge": "email-verified", "limit": "100",
//                              "kinds": ["naming", "ai-tokens", "kms"] }] }
//   }
//
// `credits` is optional: with only `federation.coin` a person who holds APrim can pay the services directly, and the
// estate pays nothing. Amounts are whole APrim as decimal strings (APrim has 6 decimals on every chain).
//
// THE ESTATE'S ID IS ITS TREASURY'S OWN ADDRESS. `EstateCredits.configure` accepts an id only from the account whose
// address it is (`estate == bytes32(uint256(uint160(msg.sender)))`), so nobody can squat another estate's id. With
// `credits.treasury` set and no `credits.estateId`, the id is that address padded to 32 bytes (`estateIdOfTreasury`);
// an `estateId` written out (text, hashed; or 0x…32 bytes, as is) still wins, for a contract that predates the rule.
import { encodeAbiParameters, encodeFunctionData, encodePacked, keccak256, pad, toBytes, type Address, type Hex } from 'viem';
import type { ClaimTicketV1 } from '@agenticprimitives/agent-naming';

/** APrim's decimals (APrim.sol `decimals() == 6`), the same on every chain. */
export const APRIM_DECIMALS = 6;
export const APRIM_SYMBOL = 'APrim';

export const SERVICE_KINDS = ['naming', 'kms', 'ai-tokens'] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];
/** The on-chain kind: `keccak256("naming" | "kms" | "ai-tokens")` (EstateCredits / FederationServices). */
export const kindHash = (k: ServiceKind): Hex => keccak256(toBytes(k));
export const SERVICE_LABEL: Record<ServiceKind, string> = { naming: 'a name', kms: 'key service (KMS)', 'ai-tokens': 'AI tokens' };

/** The badges a rule may require. A badge is evidence a third party or this Home's own system issued and checks at
 *  the moment of paying — never a balance, never on chain.
 *   - `email-verified`: a verified email on this Home.
 *   - `demo-person`: one of this Home's demo people, and ONLY while the Home runs demo people
 *     (DEMO_PERSONAS_ENABLED=true: a development estate, spec 448). A production Home never holds it for anyone, so a
 *     rule naming it pays for nobody there. It exists so a new estate is proved end to end — a demo person claims a
 *     name the estate pays for — with no inbox in the loop.
 *   - `member`: anyone signed in on this Home whose session's credential custodies their own agent — however they
 *     connected (passkey, wallet, social, email). The gate requires that of every payment already, so this badge asks
 *     nothing more. One person can make several accounts: what the estate can lose is bounded by the rule's limit per
 *     account, its daily cap and its allowance. */
export const BADGES = ['email-verified', 'demo-person', 'accredited', 'member'] as const;
export type BadgeId = (typeof BADGES)[number];

export interface FederationCoinConfig {
  /** The chain this Home's agents live on, where `credits`, `services`, `coin` and `bridge` are. */
  chainId: number;
  /** AP Commons — where names are. Equal to `chainId` when this Home is on Commons (the desk is paid locally). */
  commonsChainId: number;
  coin: Address;
  credits: Address;
  services: Address;
  /** `CommonsNameDesk` on Commons. */
  desk: Address;
  bridge: Address;
  /** Commons' priced subregistry per ending (`me`, `org`, …). An ending absent here is not paid through the desk. */
  commonsSubregistries: Partial<Record<string, Address>>;
  /** The federated naming service that answers for Commons (ap-town `apps/naming`: `GET <url>/api/name/<name>`, which
   *  a town rooted at Commons routes to the root). Absent: this Home's own town naming service
   *  (`NEXT_PUBLIC_TOWN_NAMING_ORIGIN`). */
  namingUrl: string | null;
}

export interface AccreditedBadgePolicy { badgeType: string; definitionDigest: Hex; policyDigest: Hex; rootDigest: Hex }
export function accreditedPolicy(value: unknown): AccreditedBadgePolicy {
  const v = value as AccreditedBadgePolicy;
  if (!v || typeof v !== 'object' || Object.keys(v).length !== 4 ||
      typeof v.badgeType !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_/.:#-]{0,255}$/.test(v.badgeType) ||
      ![v.definitionDigest, v.policyDigest, v.rootDigest].every(h =>
        typeof h === 'string' && /^0x[0-9a-f]{64}$/.test(h) && !/^0x0+$/.test(h)))
    throw Error('An accredited badge needs an exact type, definition, policy and trust root.');
  return { badgeType: v.badgeType, definitionDigest: v.definitionDigest, policyDigest: v.policyDigest, rootDigest: v.rootDigest };
}

export interface CreditRule {
  accredited?: AccreditedBadgePolicy;
  /** The rule's name in the declaration (`email-verified`); on chain it is `ruleHash`. */
  id: string;
  ruleHash: Hex;
  badge: BadgeId;
  /** What this rule may pay for one person in all, in APrim units. */
  limit: bigint;
  kinds: ServiceKind[];
}

export interface EstateCreditsConfig {
  /** `bytes32` on chain: a 0x…32-byte value as written, otherwise `keccak256` of the text; absent, the treasury's own
   *  address padded to 32 bytes (`estateIdOfTreasury`). */
  estateId: Hex;
  estateIdText: string;
  /** What people read: "Front Range Faith covers this". */
  estateName: string | null;
  /** The estate's treasury: the only one whose Treasuries page offers to configure the estate. */
  treasury: Address | null;
  dailyCap: bigint;
  rules: CreditRule[];
}

export interface EstateServicesConfig { coin: FederationCoinConfig; credits: EstateCreditsConfig | null }

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO = '0x0000000000000000000000000000000000000000';

/** Whole APrim as a decimal string ("100", "2.5") → units. Refuses anything else, including more than 6 places. */
export function toAprimUnits(v: string | number): bigint {
  const s = String(v).trim();
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) throw new Error(`not an APrim amount: ${JSON.stringify(v)}`);
  return BigInt(m[1]!) * 10n ** BigInt(APRIM_DECIMALS) + BigInt((m[2] ?? '').padEnd(APRIM_DECIMALS, '0'));
}

/** Units → "100" / "2.5". */
export function aprim(units: bigint): string {
  const neg = units < 0n;
  const u = neg ? -units : units;
  const whole = u / 10n ** BigInt(APRIM_DECIMALS);
  const frac = (u % 10n ** BigInt(APRIM_DECIMALS)).toString().padStart(APRIM_DECIMALS, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export const ruleHashOf = (id: string): Hex => keccak256(toBytes(id));
export const estateIdOf = (v: string): Hex => (BYTES32_RE.test(v) ? (v.toLowerCase() as Hex) : keccak256(toBytes(v)));
/** The estate id a treasury may configure: its own address, left-padded to 32 bytes (`bytes32(uint256(uint160(t)))`). */
export const estateIdOfTreasury = (treasury: Address): Hex => pad(treasury.toLowerCase() as Hex, { size: 32 });
/** Whether `estateId` is the one `treasury` may configure on an `EstateCredits` that refuses squatting. */
export const isTreasuryEstateId = (estateId: Hex, treasury: Address): boolean => estateId.toLowerCase() === estateIdOfTreasury(treasury);

function address(v: unknown, where: string, optional = false): Address | null {
  if (v == null && optional) return null;
  if (typeof v !== 'string' || !ADDRESS_RE.test(v) || v.toLowerCase() === ZERO) throw new Error(`${where} is not an address`);
  return v.toLowerCase() as Address;
}

/**
 * Read the estate-services document. `undefined`/empty → `null` (the feature is absent, the Home works as today).
 * Present but malformed → throws, naming what is wrong. `expectChainId`, when given, must be the coin's `chainId`:
 * a payment is signed over a chain id, and one for another chain is refused with nothing useful to say.
 */
export function parseEstateServicesConfig(raw: string | undefined | null, expectChainId?: number): EstateServicesConfig | null {
  if (raw == null || !raw.trim()) return null;
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch { throw new Error('ESTATE_SERVICES_JSON is not valid JSON'); }
  const d = doc as { federation?: { coin?: Record<string, unknown> }; credits?: Record<string, unknown> };
  const c = d?.federation?.coin;
  if (!c || typeof c !== 'object') throw new Error('ESTATE_SERVICES_JSON has no federation.coin block');
  const chainId = Number(c.chainId);
  const commonsChainId = Number(c.commonsChainId ?? c.chainId);
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error('federation.coin.chainId is not a chain id');
  if (!Number.isInteger(commonsChainId) || commonsChainId <= 0) throw new Error('federation.coin.commonsChainId is not a chain id');
  if (expectChainId !== undefined && chainId !== expectChainId) throw new Error(`federation.coin.chainId is ${chainId}, but this Home is on chain ${expectChainId}`);
  const subs: Partial<Record<string, Address>> = {};
  const rawSubs = (c.commonsSubregistries ?? {}) as Record<string, unknown>;
  if (typeof rawSubs !== 'object' || Array.isArray(rawSubs)) throw new Error('federation.coin.commonsSubregistries must be an object');
  for (const [tld, a] of Object.entries(rawSubs)) {
    if (!/^[a-z0-9-]+$/.test(tld)) throw new Error(`federation.coin.commonsSubregistries: bad ending ${JSON.stringify(tld)}`);
    subs[tld] = address(a, `federation.coin.commonsSubregistries.${tld}`)!;
  }
  const coin: FederationCoinConfig = {
    chainId, commonsChainId,
    coin: address(c.coin, 'federation.coin.coin')!,
    credits: address(c.credits, 'federation.coin.credits')!,
    services: address(c.services, 'federation.coin.services')!,
    desk: address(c.desk, 'federation.coin.desk')!,
    bridge: address(c.bridge, 'federation.coin.bridge')!,
    commonsSubregistries: subs,
    namingUrl: namingUrlOf(c.namingUrl),
  };
  return { coin, credits: d.credits == null ? null : parseCredits(d.credits) };
}

function namingUrlOf(v: unknown): string | null {
  if (v == null || v === '') return null;
  try {
    const u = new URL(String(v));
    if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') throw new Error();
    return u.origin;
  } catch { throw new Error('federation.coin.namingUrl is not an https origin'); }
}

function parseCredits(cr: Record<string, unknown>): EstateCreditsConfig {
  if (typeof cr !== 'object' || Array.isArray(cr)) throw new Error('credits must be an object');
  if (cr.estateId != null && typeof cr.estateId !== 'string') throw new Error('credits.estateId must be text or 0x…32 bytes');
  const treasury = address(cr.treasury, 'credits.treasury', true);
  const written = typeof cr.estateId === 'string' ? cr.estateId.trim() : '';
  // No id written: the treasury's own address is the id (the only one it may configure). Neither: nothing to name it by.
  const idText = written || (treasury ? estateIdOfTreasury(treasury) : '');
  if (!idText) throw new Error('credits.treasury (or credits.estateId) is required: the estate id is the treasury\'s own address');
  if (cr.dailyCap == null) throw new Error('credits.dailyCap is required (whole APrim the treasury may pay per day)');
  const dailyCap = toAprimUnits(cr.dailyCap as string);
  if (!Array.isArray(cr.rules)) throw new Error('credits.rules must be a list');
  const seen = new Set<string>();
  const rules = cr.rules.map((r, i): CreditRule => {
    const x = r as { id?: unknown; badge?: unknown; accredited?: unknown; limit?: unknown; kinds?: unknown };
    const id = typeof x.id === 'string' ? x.id.trim() : '';
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error(`credits.rules[${i}].id must be a short lowercase name`);
    if (seen.has(id)) throw new Error(`credits.rules: ${id} appears twice`);
    seen.add(id);
    if (typeof x.badge !== 'string' || !(BADGES as readonly string[]).includes(x.badge)) throw new Error(`credits.rules[${i}].badge ${JSON.stringify(x.badge)} is not a badge this Home can check (${BADGES.join(', ')})`);
    const accredited = x.badge === 'accredited' ? accreditedPolicy(x.accredited) : undefined;
    if (x.accredited !== undefined && !accredited) throw Error('Only accredited rules may declare badge trust.');
    const limit = toAprimUnits(x.limit as string);
    if (limit <= 0n) throw new Error(`credits.rules[${i}].limit must be more than 0`);
    if (!Array.isArray(x.kinds) || x.kinds.length === 0) throw new Error(`credits.rules[${i}].kinds must name at least one service`);
    const kinds = x.kinds.map((k) => {
      if (!(SERVICE_KINDS as readonly string[]).includes(String(k))) throw new Error(`credits.rules[${i}].kinds: ${JSON.stringify(k)} is not a service (${SERVICE_KINDS.join(', ')})`);
      return k as ServiceKind;
    });
    return { id, ruleHash: ruleHashOf(id), badge: x.badge as BadgeId, ...(accredited ? { accredited } : {}), limit, kinds: [...new Set(kinds)] };
  });
  // A caller may select a rule by id. Never let another rule bypass a
  // protected service's accredited badge requirement.
  for (const rule of rules) if (rule.accredited && rules.some(r => r !== rule && r.kinds.some(k => rule.kinds.includes(k))))
    throw Error('An accredited service must have one exclusive payment rule.');
  return {
    estateId: estateIdOf(idText), estateIdText: idText,
    estateName: typeof cr.estateName === 'string' && cr.estateName.trim() ? cr.estateName.trim() : null,
    treasury,
    dailyCap, rules,
  };
}

/** The rule that covers `kind`: the one named, or the first that lists it. `null` = the estate does not pay it. */
export function ruleFor(credits: EstateCreditsConfig | null, kind: ServiceKind, ruleId?: string): CreditRule | null {
  if (!credits) return null;
  const r = ruleId ? credits.rules.find((x) => x.id === ruleId) : credits.rules.find((x) => x.kinds.includes(kind));
  return r && r.kinds.includes(kind) ? r : null;
}

// ── the public projection a browser reads (GET /connect/estate-services) ──────────────────────────────────────
export interface EstateServicesPublic {
  protectedNaming?: true;
  enabled: true;
  coin: Omit<FederationCoinConfig, never>;
  credits: null | { estateId: Hex; estateIdText: string; estateName: string | null; treasury: Address | null; dailyCap: string; rules: { id: string; ruleHash: Hex; badge: BadgeId; accredited?: AccreditedBadgePolicy; limit: string; kinds: ServiceKind[] }[] };
  /** The address this Home's payment gate signs with (what the operator configures), or null with no gate key. */
  gate: Address | null;
  /** The estate's APPLICATION to the federation, read by its operator (`ap-studio federation approve <estate>`), who
   *  then trusts `namingGate` on AP Commons' priced registrars and allocates APrim to `treasury`. All public:
   *  the address of this Home's NAMING_GATE_PRIVATE_KEY (null without one), the treasury, and the estate's name. */
  namingGate: Address | null;
  treasury: Address | null;
  estateName: string | null;
}
export type EstateServicesAnswer = EstateServicesPublic | { enabled: false; error?: string };

export function toPublic(cfg: EstateServicesConfig, gate: Address | null, namingGate: Address | null = null): EstateServicesPublic {
  const cr = cfg.credits;
  return {
    enabled: true, coin: cfg.coin, gate, namingGate, treasury: cr?.treasury ?? null, estateName: cr?.estateName ?? null,
    credits: cr ? {
      estateId: cr.estateId, estateIdText: cr.estateIdText, estateName: cr.estateName, treasury: cr.treasury,
      dailyCap: cr.dailyCap.toString(),
      rules: cr.rules.map((r) => ({ id: r.id, ruleHash: r.ruleHash, badge: r.badge, ...(r.accredited ? { accredited: r.accredited } : {}), limit: r.limit.toString(), kinds: r.kinds })),
    } : null,
  };
}

// ── the Payment (EIP-712, EstateCredits domain "EstateCredits" / "1") ──────────────────────────────────────────
export interface EstatePayment {
  estate: Hex; rule: Hex; person: Address; limit: bigint; chainId: bigint; service: Address; kind: Hex;
  amount: bigint; dataHash: Hex; bind: Hex; expiry: bigint; nonce: Hex;
}
export const PAYMENT_TYPES = {
  Payment: [
    { name: 'estate', type: 'bytes32' }, { name: 'rule', type: 'bytes32' }, { name: 'person', type: 'address' },
    { name: 'limit', type: 'uint256' }, { name: 'chainId', type: 'uint64' }, { name: 'service', type: 'address' },
    { name: 'kind', type: 'bytes32' }, { name: 'amount', type: 'uint256' }, { name: 'dataHash', type: 'bytes32' },
    { name: 'bind', type: 'bytes32' }, { name: 'expiry', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
} as const;
export const paymentDomain = (chainId: number, credits: Address) => ({ name: 'EstateCredits', version: '1', chainId, verifyingContract: credits }) as const;

export type PaymentWire = { [K in keyof EstatePayment]: string };
export const paymentToWire = (p: EstatePayment): PaymentWire => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])) as PaymentWire;
export function paymentFromWire(w: PaymentWire): EstatePayment {
  return {
    estate: w.estate as Hex, rule: w.rule as Hex, person: w.person as Address, limit: BigInt(w.limit), chainId: BigInt(w.chainId),
    service: w.service as Address, kind: w.kind as Hex, amount: BigInt(w.amount), dataHash: w.dataHash as Hex, bind: w.bind as Hex,
    expiry: BigInt(w.expiry), nonce: w.nonce as Hex,
  };
}

// ── the requests a payment is bound to ─────────────────────────────────────────────────────────────────────────
const CLAIM_TICKET_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'parentNode', type: 'bytes32' }, { name: 'label', type: 'string' }, { name: 'owner', type: 'address' },
    { name: 'payer', type: 'address' }, { name: 'price', type: 'uint256' }, { name: 'domain', type: 'bytes32' },
    { name: 'expiry', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** The name desk's request: `abi.encode(ClaimTicket, gateSig, refundTo)` (CommonsNameDesk._claim). `refundTo` is the
 *  estate's treasury when the estate pays (a refund never reaches the person), zero when the person pays. */
export function encodeDeskRequest(ticket: ClaimTicketV1, ticketSignature: Hex, refundTo: Address | null): Hex {
  return encodeAbiParameters([CLAIM_TICKET_TUPLE, { type: 'bytes' }, { type: 'address' }], [ticket, ticketSignature, refundTo ?? ZERO]);
}

/** A payment bound to one name: `keccak256(parentNode ‖ keccak256(label))` — the name's node (EstateCredits._authorize). */
export const nameBind = (parentNode: Hex, label: string): Hex => keccak256(encodePacked(['bytes32', 'bytes32'], [parentNode, keccak256(toBytes(label))]));

/** A metered service's request is empty: `FederationServices.serve` ignores it, and the payment itself names the
 *  person, the kind and the amount. */
export const METERED_REQUEST: Hex = '0x';

// ── ABIs (the surfaces this Home calls; spec 460, agenticprimitives packages/contracts/src/coin) ─────────────
const PAYMENT_TUPLE = {
  type: 'tuple', name: 'p',
  components: PAYMENT_TYPES.Payment.map((f) => ({ name: f.name, type: f.type })),
} as const;

export const estateCreditsAbi = [
  { type: 'function', name: 'configure', stateMutability: 'nonpayable', inputs: [{ name: 'estate', type: 'bytes32' }, { name: 'gate', type: 'address' }, { name: 'dailyCap', type: 'uint128' }, { name: 'onlyKind', type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'pay', stateMutability: 'nonpayable', inputs: [PAYMENT_TUPLE, { name: 'gateSig', type: 'bytes' }, { name: 'data', type: 'bytes' }], outputs: [{ name: 'message', type: 'bytes32' }] },
  { type: 'function', name: 'left', stateMutability: 'view', inputs: [{ name: 'estate', type: 'bytes32' }, { name: 'rule', type: 'bytes32' }, { name: 'person', type: 'address' }, { name: 'limit', type: 'uint256' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'estates', stateMutability: 'view', inputs: [{ name: '', type: 'bytes32' }], outputs: [
    { name: 'treasury', type: 'address' }, { name: 'gate', type: 'address' }, { name: 'dailyCap', type: 'uint128' }, { name: 'spentToday', type: 'uint128' },
    { name: 'day', type: 'uint64' }, { name: 'spentTotal', type: 'uint128' }, { name: 'onlyKind', type: 'bytes32' },
  ] },
  { type: 'function', name: 'listed', stateMutability: 'view', inputs: [{ name: '', type: 'uint64' }, { name: '', type: 'address' }, { name: '', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;

export const federationServicesAbi = [
  { type: 'function', name: 'prepay', stateMutability: 'nonpayable', inputs: [{ name: 'kind', type: 'bytes32' }, { name: 'beneficiary', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [] },
  { type: 'function', name: 'prepaid', stateMutability: 'view', inputs: [{ name: '', type: 'bytes32' }, { name: '', type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

export const nameDeskAbi = [
  { type: 'function', name: 'serve', stateMutability: 'nonpayable', inputs: [{ name: 'kind', type: 'bytes32' }, { name: 'beneficiary', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'data', type: 'bytes' }], outputs: [] },
] as const;

export const aprimBridgeAbi = [
  { type: 'function', name: 'sendAndCall', stateMutability: 'nonpayable', inputs: [{ name: 'dstChain', type: 'uint64' }, { name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'data', type: 'bytes' }], outputs: [{ type: 'bytes32' }] },
] as const;

export const erc20Abi = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

export interface Call { to: Address; value: bigint; data: Hex }
const call = (to: Address, data: Hex): Call => ({ to, value: 0n, data });

/** The person's agent presents the gate's payment: the ONLY call a covered payment makes. */
export const buildEstatePayCall = (credits: Address, p: EstatePayment, gateSig: Hex, data: Hex): Call =>
  call(credits, encodeFunctionData({ abi: estateCreditsAbi, functionName: 'pay', args: [p, gateSig, data] }));

/** Operator: configure the estate, as its treasury. `estate` is the treasury's own padded address
 *  (`estateIdOfTreasury`) — the id `configure` accepts from it. `onlyKind` zero = any listed service. */
export const buildConfigureCall = (credits: Address, estate: Hex, gate: Address, dailyCap: bigint, onlyKind: Hex = `0x${'0'.repeat(64)}`): Call =>
  call(credits, encodeFunctionData({ abi: estateCreditsAbi, functionName: 'configure', args: [estate, gate, dailyCap, onlyKind] }));

/** Operator: the treasury's spending limit for `EstateCredits` (an ERC-20 allowance; zero revokes). */
export const buildAllowanceCall = (coin: Address, credits: Address, amount: bigint): Call =>
  call(coin, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [credits, amount] }));

/** A person paying a metered service from APrim they hold: approve, prepay for themselves, clear the approval. */
export function buildDirectPrepayCalls(coin: FederationCoinConfig, kind: Exclude<ServiceKind, 'naming'>, person: Address, amount: bigint): Call[] {
  return [
    call(coin.coin, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [coin.services, amount] })),
    call(coin.services, encodeFunctionData({ abi: federationServicesAbi, functionName: 'prepay', args: [kindHash(kind), person, amount] })),
  ];
}

/** A person paying for a name with APrim they hold: on Commons, the desk directly (approve + serve); from another
 *  chain, the bridge carries the coin and the request to the desk (`sendAndCall` burns from the caller — no approval). */
export function buildDirectNameCalls(coin: FederationCoinConfig, person: Address, amount: bigint, deskRequest: Hex): Call[] {
  if (coin.commonsChainId === coin.chainId) {
    return [
      call(coin.coin, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [coin.desk, amount] })),
      call(coin.desk, encodeFunctionData({ abi: nameDeskAbi, functionName: 'serve', args: [kindHash('naming'), person, amount, deskRequest] })),
    ];
  }
  return [call(coin.bridge, encodeFunctionData({ abi: aprimBridgeAbi, functionName: 'sendAndCall', args: [BigInt(coin.commonsChainId), coin.desk, amount, deskRequest] }))];
}

// ── what the screens say (pure, tested) ────────────────────────────────────────────────────────────────────────
/** "Front Range Faith covers this" — the estate's name, or this Home's brand when the declaration names none. */
export const estateDisplayName = (credits: { estateName: string | null } | null, brand: string): string => credits?.estateName ?? brand;

/** The gate's refusal when the estate's treasury cannot pay now (its allowance to EstateCredits, or its balance, is
 *  below the price). One code, one sentence: no amounts, no addresses. */
export const ESTATE_FUNDS_SPENT = 'estate_funds_spent';
export const estateSpentLine = (estate: string, kind: ServiceKind): string =>
  `${estate} has used up what it set aside for ${kind === 'naming' ? 'names' : 'these services'}. Ask the estate’s operator to top it up, then try again.`;

/** What a person reads when their agent's operation could not be prepared (the build step failed: the call would
 *  revert, or the chain could not be asked). The raw estimation text stays in the server's log. */
export const PAYMENT_NOT_PREPARED = 'This payment could not be prepared, so nothing was sent and nothing was charged. Try again in a moment. If it keeps failing, tell the estate’s operator.';
export const plainPaymentError = (error: string): string => /buildCallUserOp|build-call failed|could not be estimated/i.test(error) ? PAYMENT_NOT_PREPARED : error;

export type Coverage =
  | { state: 'none' }                                       // no rule covers this service here
  | { state: 'covers'; left: bigint }                       // the estate pays, with `left` remaining for the person
  | { state: 'short'; left: bigint }                        // a rule covers it but too little is left for this price
  | { state: 'spent'; line: string }                        // the estate's treasury cannot pay it now (the gate's sentence)
  | { state: 'badge'; badge: BadgeId; need: 'email' | 'verify' | 'demo' }; // the badge is not shown (yet) for the person

/** The one line under a covered payment. */
export function coverageLine(estate: string, c: Coverage, price: bigint | null): string {
  switch (c.state) {
    case 'none': return '';
    case 'badge': return c.need === 'demo'
      ? `${estate} pays for this for its demo people only.`
      : c.need === 'email'
      ? `${estate} pays for this for people with a verified email on this Home — name yours below.`
      : 'That is not a verified email of yours on this Home. Add it under Security, verify the code, then come back.';
    case 'short': return `${estate} covers ${aprim(c.left)} more ${APRIM_SYMBOL} of services for you — not enough for this one${price !== null ? ` (${aprim(price)} ${APRIM_SYMBOL})` : ''}.`;
    case 'spent': return c.line;
    case 'covers': return `${estate} covers this. It covers ${aprim(c.left)} more ${APRIM_SYMBOL} of services for you.`;
  }
}

/** Coverage from the gate's answer (a preview). */
export function coverageFrom(answer: { ok: boolean; left?: string; error?: string; detail?: string; badge?: BadgeId; need?: 'email' | 'verify' | 'demo' } | null, price: bigint | null): Coverage {
  if (!answer) return { state: 'none' };
  if (answer.ok && answer.left != null) {
    const left = BigInt(answer.left);
    return price !== null && left < price ? { state: 'short', left } : { state: 'covers', left };
  }
  if (answer.error === 'over_limit' && answer.left != null) return { state: 'short', left: BigInt(answer.left) };
  if (answer.error === ESTATE_FUNDS_SPENT) return { state: 'spent', line: answer.detail ?? 'The estate cannot pay for this just now. Ask the estate’s operator, then try again.' };
  if (answer.error === 'badge_required' && answer.badge) return { state: 'badge', badge: answer.badge, need: answer.need ?? 'email' };
  return { state: 'none' };
}

/** The operator's panel: what is done, and what to click next. */
export interface EstateOnChain { treasury: Address; gate: Address; dailyCap: bigint; spentToday: bigint; onlyKind: Hex }
export type OperatorStep = 'configure' | 'not-yours' | 'gate-differs' | 'allowance' | 'ready';
export function operatorStep(input: { treasury: Address; homeGate: Address | null; onChain: EstateOnChain | null; allowance: bigint | null }): OperatorStep {
  const lc = (a: string) => a.toLowerCase();
  const e = input.onChain;
  if (!e || lc(e.treasury) === ZERO) return 'configure';
  if (lc(e.treasury) !== lc(input.treasury)) return 'not-yours';
  if (!input.homeGate || lc(e.gate) !== lc(input.homeGate) || e.dailyCap === 0n) return 'gate-differs';
  if (!input.allowance || input.allowance === 0n) return 'allowance';
  return 'ready';
}

// ── names on Commons, when Commons is another chain (the bridged purchase) ─────────────────────────────────────
/** Commons is not this Home's chain: a name is paid here, carried by the bridge, and claimed there. */
export const isBridged = (coin: Pick<FederationCoinConfig, 'chainId' | 'commonsChainId'>): boolean => coin.commonsChainId !== coin.chainId;

/** What the federated naming service says of a name (`GET /api/name/<name>`; ap-town apps/naming NameView). */
export interface CommonsNameRead { status: string; owner: string | null; agent: string | null }
export type CommonsNameState = 'available' | 'mine' | 'target' | 'taken' | 'unclaimable' | 'unknown';

/** The purchase card's reading of a Commons name, for `person`: free to claim, already theirs, someone else's. */
export function commonsNameState(v: CommonsNameRead | null, person: string): CommonsNameState {
  if (!v || typeof v.status !== 'string') return 'unknown';
  if (v.status === 'available' || v.status === 'expired') return 'available';
  if (v.status === 'registered') {
    // Spec 462 T04. The resolver target can change independently of ownership.
    // This display result alone can never support credential issuance.
    const account = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{40}$/i.test(s) && !/^0x0{40}$/i.test(s);
    if (!account(person) || !account(v.owner)) return 'unknown';
    const p = person.toLowerCase();
    if (v.owner.toLowerCase() === p) return 'mine';
    return account(v.agent) && v.agent.toLowerCase() === p ? 'target' : 'taken';
  }
  return 'unclaimable'; // invalid, not-claimable
}
