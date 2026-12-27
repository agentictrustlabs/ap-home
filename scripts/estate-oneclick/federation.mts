// THE FEDERATION STEP'S PURE HALF — what the town says about the federation's coin, what the estate declared, and the
// Home's ESTATE_SERVICES_JSON made from the two. No key, no RPC, no file: run.mts's `federation` step reads and signs,
// this decides, and readiness.test.mts drives it with plain values.
//
// A town that has joined the federation's coin (APrim, spec 460) says so in its descriptor (`/.well-known/ap-town.json`,
// covered by the town's signature like every other fact the build reads):
//
//   "federation": {
//     "coin": { "commonsChainId": 3431798, "coin": "0x…", "credits": "0x…", "services": "0x…", "desk": "0x…",
//               "bridge": "0x…", "commonsSubregistries": { "me": "0x…", "org": "0x…", … }, ["namingUrl": "https://…"] },
//     "approvals": "<url where the federation lists approved estates>"
//   }
//
// No block: the town has not joined, and the step is skipped (the estate works exactly as before — spec 460 §0d).
// A block that is there but wrong stops the build, said once (ADR-0013: no silent fallbacks).
//
// WHAT THE ESTATE PAYS BY DEFAULT: NOTHING (spec 460 §0d). Its treasury is made and EstateCredits configured with its
// payment gate and a daily cap (1000 APrim unless declared), but the allowance — the most the treasury can EVER pay —
// is left at 0 and no rule covers anyone. The estate pays for its people only once the federation has allocated it
// APrim AND it has raised the allowance and declared a rule (estateServices in its declaration, or the Treasuries page).
import { parseEstateServicesConfig, toAprimUnits, type EstateServicesConfig } from '../../apps/home/src/lib/estate-services';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;

export interface FederationCoin {
  commonsChainId: number;
  coin: string; credits: string; services: string; desk: string; bridge: string;
  commonsSubregistries: Record<string, string>;
  namingUrl?: string;
}
export interface FederationBlock { coin: FederationCoin; approvals?: string }

/** What a skipped step says (the progress line reads `[skipped] federation — the town has not joined the federation coin`). */
export const NOT_JOINED = 'the town has not joined the federation coin';

const addr = (v: unknown, where: string): string => {
  if (typeof v !== 'string' || !ADDRESS_RE.test(v) || ZERO.test(v)) throw new Error(`the town's federation.${where} is not an address`);
  return v.toLowerCase();
};

/** The town's `federation` block, checked. `undefined`/`null` → null (not joined); anything malformed throws. */
export function parseFederationBlock(raw: unknown): FederationBlock | null {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the town\'s federation block is not an object');
  const f = raw as { coin?: Record<string, unknown>; approvals?: unknown };
  const c = f.coin;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('the town\'s federation block has no coin');
  const commonsChainId = Number(c.commonsChainId);
  if (!Number.isInteger(commonsChainId) || commonsChainId <= 0) throw new Error('the town\'s federation.coin.commonsChainId is not a chain id');
  const subsRaw = c.commonsSubregistries ?? {};
  if (typeof subsRaw !== 'object' || Array.isArray(subsRaw)) throw new Error('the town\'s federation.coin.commonsSubregistries is not an object');
  const commonsSubregistries: Record<string, string> = {};
  for (const [tld, a] of Object.entries(subsRaw as Record<string, unknown>)) {
    if (!/^[a-z0-9-]+$/.test(tld)) throw new Error(`the town's federation.coin.commonsSubregistries has a bad ending ${JSON.stringify(tld)}`);
    commonsSubregistries[tld] = addr(a, `coin.commonsSubregistries.${tld}`);
  }
  const https = (v: unknown, where: string): string => {
    if (typeof v !== 'string' || !/^https:\/\/[^\s]+$/.test(v)) throw new Error(`the town's federation.${where} is not an https URL`);
    return v;
  };
  const coin: FederationCoin = {
    commonsChainId,
    coin: addr(c.coin, 'coin.coin'), credits: addr(c.credits, 'coin.credits'), services: addr(c.services, 'coin.services'),
    desk: addr(c.desk, 'coin.desk'), bridge: addr(c.bridge, 'coin.bridge'), commonsSubregistries,
    ...(c.namingUrl != null ? { namingUrl: https(c.namingUrl, 'coin.namingUrl') } : {}),
  };
  return { coin, ...(f.approvals != null ? { approvals: https(f.approvals, 'approvals') } : {}) };
}

/** The estate's own choices, from its declaration's optional `estateServices` block. Absent amounts are `null`: the
 *  build then leaves what is on chain as it is (a first configuration's cap is 1000 APrim; the allowance stays 0). */
export interface EstateServicesChoice {
  dailyCap: bigint | null;
  limit: bigint | null;
  rules: unknown[];
}
export interface DeclaredEstateServices { dailyCap?: string; limit?: string; rules?: unknown[] }

export function estateServicesChoice(declared: DeclaredEstateServices | undefined): EstateServicesChoice {
  if (declared == null) return { dailyCap: null, limit: null, rules: [] };
  if (typeof declared !== 'object' || Array.isArray(declared)) throw new Error('the declaration\'s estateServices is not an object');
  const amount = (v: unknown, where: string): bigint | null => {
    if (v == null) return null;
    try { return toAprimUnits(String(v)); } catch { throw new Error(`the declaration's estateServices.${where} is not whole APrim (e.g. "1000")`); }
  };
  if (declared.rules != null && !Array.isArray(declared.rules)) throw new Error('the declaration\'s estateServices.rules is not a list');
  return { dailyCap: amount(declared.dailyCap, 'dailyCap'), limit: amount(declared.limit, 'limit'), rules: declared.rules ?? [] };
}

/** APrim units → the document's whole-APrim string ("1000", "2.5"). */
const whole = (u: bigint): string => {
  const w = u / 1_000_000n; const f = (u % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return f ? `${w}.${f}` : String(w);
};

/**
 * The Home's ESTATE_SERVICES_JSON: the coin from the town, this estate's treasury and name, its cap and its rules
 * (none by default). Parsed back with the Home's own parser before it is returned, so the build never installs a
 * document the Home would refuse.
 */
export function estateServicesDocument(o: { chainId: number; coin: FederationCoin; estateName: string; treasury: string; dailyCap: bigint; rules: unknown[] }): { json: string; parsed: EstateServicesConfig } {
  const doc = {
    federation: { coin: { chainId: o.chainId, ...o.coin } },
    credits: { estateName: o.estateName, treasury: o.treasury.toLowerCase(), dailyCap: whole(o.dailyCap), rules: o.rules },
  };
  const json = JSON.stringify(doc);
  const parsed = parseEstateServicesConfig(json, o.chainId);
  if (!parsed?.credits?.treasury) throw new Error('the estate-services document did not parse back with a treasury');
  return { json, parsed };
}

/** What the Home must publish at GET /connect/estate-services once the step is done — the federation operator's
 *  `ap-studio federation approve <estate>` reads exactly these. A list of what disagrees; empty = published. */
export function publishedFindings(answer: Record<string, unknown> | null, want: { gate: string; namingGate: string; treasury: string; estateName: string }): string[] {
  if (!answer || answer.enabled !== true) return [`the Home does not publish its estate services yet (${answer ? JSON.stringify(answer).slice(0, 120) : 'no answer'})`];
  const out: string[] = [];
  const same = (k: 'gate' | 'namingGate' | 'treasury') => String(answer[k] ?? '').toLowerCase() === want[k].toLowerCase();
  if (!same('gate')) out.push(`gate is ${String(answer.gate)}, not ${want.gate}`);
  if (!same('namingGate')) out.push(`namingGate is ${String(answer.namingGate)}, not ${want.namingGate}`);
  if (!same('treasury')) out.push(`treasury is ${String(answer.treasury)}, not ${want.treasury}`);
  if (answer.estateName !== want.estateName) out.push(`estateName is ${JSON.stringify(answer.estateName)}, not ${JSON.stringify(want.estateName)}`);
  return out;
}
