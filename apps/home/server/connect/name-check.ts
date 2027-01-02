// GET /connect/name-check?name=<label>[&owner=<0x…>] — CAN THIS NAME BE CLAIMED, and if not, why.
//
// One place holds the rules a person's name is held to, and every claim path runs them from here:
//   - `labelRefusal`   the label itself (its form; the labels no name may take);
//   - `domainRefusal`  the domain rule (`NAMING_DOMAIN_RULE`), with the holder's proof when the owner is known;
//   - `claimRefusal`   the owner's one claim at the name desk (server/_lib/commons-claim.ts).
// The naming gate's ticket (naming-ticket.ts) and the free-name lookup (name.ts) call the first two; the estate's
// payment (estate-pay.ts) and the ticket call the third. `nameClaimCheck` below runs all of them, plus who holds the
// name now, so a name this says can be claimed is not then refused for a reason written here. A question that could
// not be asked (DNS, the chain, the desk) is "could not check": never free.
//
// Public, like /connect/name-info: everything read is public, nothing is signed, nothing is kept.
import { labelClaimViolation } from '@agenticprimitives/agent-naming';
import type { Address } from 'viem';
import { AgentNamingClient, namesRoot } from '../../src/lib/rooted-naming';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { AGENT_NAME_PARENTS, CLAIMABLE_TLDS, NEW_PERSON_TLD, TOWN_NAMING_ORIGIN } from '../../src/lib/domain';
import { commonsNameState, parseEstateServicesConfig, type CommonsNameRead, type CommonsNameState, type EstateServicesPublic } from '../../src/lib/estate-services';
import { personNameRoute } from '../../src/lib/person-name-route';
import { nameCheckOf, type NameCheck, type NameCheckReason } from '../../src/lib/name-check';
import { suggestedLabel } from '../../src/lib/naming-return';
import { claimRefusal } from '../_lib/commons-claim';
import { jsonCors, preflight, type FnContext } from '../_lib/server-broker';

// ── the domain rule's public facts (DNS over HTTPS) ────────────────────────────────────────────────────────────
/** The endings a label is checked against under the `label` rule (spec 431 §3 — the owner's choice: .com and .org). */
const PROTECTING_TLDS = ['com', 'org'] as const;

/** Does `host` exist in DNS (A, AAAA, MX or NS)? A public fact, read over DNS-over-HTTPS. `null` = could not ask. */
export async function dnsExists(host: string, fetchFn: typeof fetch = fetch): Promise<boolean | null> {
  try {
    for (const type of ['A', 'AAAA', 'MX', 'NS']) {
      const r = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' } });
      if (!r.ok) return null;
      const b = (await r.json()) as { Status?: number; Answer?: unknown[] };
      if (b.Status === 0 && Array.isArray(b.Answer) && b.Answer.length > 0) return true;
    }
    return false;
  } catch { return null; }
}

/**
 * Which domain rule this Home applies (`NAMING_DOMAIN_RULE`; the owner's choice, 2026-12-21):
 *   - `exact` (the default): a name need not exist in DNS, but the name itself (`maya.me`) must NOT be a registered
 *     internet domain — unless its holder's `_ens.<name> TXT "a=<owner>"` names the owner (the ENS format).
 *   - `label`: the earlier rule — `<label>.com` / `<label>.org` existing needs a verified email at that domain.
 *   - `off`: no DNS check at all.
 */
export type DomainRule = 'exact' | 'label' | 'off';
export const domainRule = (env: { NAMING_DOMAIN_RULE?: string } | undefined): DomainRule => {
  const v = (env?.NAMING_DOMAIN_RULE ?? '').trim().toLowerCase();
  return v === 'label' || v === 'off' ? v : 'exact';
};

/** Does `_ens.<name>` carry `a=<owner>`? The domain holder's proof, ENS's format. `null` = could not ask. */
export async function dnsProves(name: string, owner: string, fetchFn: typeof fetch = fetch): Promise<boolean | null> {
  try {
    const r = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent('_ens.' + name)}&type=TXT`, { headers: { accept: 'application/dns-json' } });
    if (!r.ok) return null;
    const b = (await r.json()) as { Answer?: { type?: number; data?: string }[] };
    const want = 'a=' + owner.toLowerCase();
    return (b.Answer ?? []).some((a) => a.type === 16 && String(a.data ?? '').replace(/"/g, '').split(/\s+/).some((kv) => kv.toLowerCase() === want));
  } catch { return null; }
}

/** The `exact` rule's answer for `name` (and, when known, the owner who would hold it). Never "free" when DNS could not be asked. */
export async function exactDomainCheck(name: string, owner: string | null, fetchFn: typeof fetch = fetch): Promise<{ registered: boolean; proven: boolean; unknown: boolean }> {
  const exists = await dnsExists(name, fetchFn);
  if (exists === null) return { registered: false, proven: false, unknown: true };
  if (!exists) return { registered: false, proven: false, unknown: false };
  const proven = owner ? await dnsProves(name, owner, fetchFn) : false;
  return { registered: true, proven: proven === true, unknown: proven === null };
}

/** The refusal a registered internet domain gets under the `exact` rule. */
export const domainTakenBody = (name: string, owner: string | null) => ({
  error: 'domain_registered', name,
  detail: `${name} is a registered internet domain, so it can't be claimed here without its holder's proof.` +
    (owner ? ` The holder adds  _ens.${name}  TXT  "a=${owner}"  and claims again` : '') + ' — or choose another name.',
});

/** The domain that protects `label`, if any: the first of `<label>.com`, `<label>.org` that exists. */
export async function protectingDomain(label: string, fetchFn: typeof fetch = fetch): Promise<{ domain: string | null; unknown: boolean }> {
  let unknown = false;
  for (const tld of PROTECTING_TLDS) {
    const host = `${label}.${tld}`;
    const r = await dnsExists(host, fetchFn);
    if (r === true) return { domain: host, unknown: false };
    if (r === null) unknown = true;
  }
  return { domain: null, unknown };
}

// ── the rules, each as the refusal it gives ────────────────────────────────────────────────────────────────────
/** A refusal as the claim paths answer it (`status`, `error`, `detail`, …) and as the check names it (`reason`). */
export interface NameRefusal { reason: NameCheckReason; status: number; error: string; detail: string; name?: string; domain?: string; need?: 'email' }

export const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
/** The label's form: three or more of a–z, 0–9 and hyphens, not at the ends. */
export function labelFormRefusal(label: string): NameRefusal | null {
  return LABEL_RE.test(label) && label.length >= 3 ? null
    : { reason: 'invalid', status: 400, error: 'bad_label', detail: 'A label is three or more of a–z, 0–9 and hyphens, not at the ends.' };
}
/** A label no name may take under `tld` (the package's claim rule: reserved words, and `-<type>` under a bare-host root). */
export function labelReservedRefusal(label: string, tld: string): NameRefusal | null {
  const v = labelClaimViolation(label, { root: tld });
  return v ? { reason: 'reserved', status: 400, error: v.code, detail: v.detail } : null;
}
const DNS_UNAVAILABLE: NameRefusal = { reason: 'unavailable', status: 503, error: 'dns_unavailable', detail: 'The domain check could not run just now; try again in a moment.' };

/**
 * THE DOMAIN RULE. Null when it has nothing against the claim. Under `label`, a refusal that carries `domain` is the
 * one a verified email at that domain answers (the ticket goes on to check the email; nothing else can).
 */
export async function domainRefusal(i: { label: string; tld: string; owner: string | null; rule: DomainRule }, fetchFn: typeof fetch = fetch): Promise<NameRefusal | null> {
  const name = `${i.label}.${i.tld}`;
  if (i.rule === 'off') return null;
  if (i.rule === 'exact') {
    const x = await exactDomainCheck(name, i.owner, fetchFn);
    if (x.unknown) return DNS_UNAVAILABLE;
    return x.registered && !x.proven ? { reason: 'internet_domain', status: 403, ...domainTakenBody(name, i.owner) } : null;
  }
  const { domain, unknown } = await protectingDomain(i.label, fetchFn);
  if (unknown && !domain) return DNS_UNAVAILABLE;
  return domain ? { reason: 'domain_email_needed', status: 402, error: 'domain_protected', domain, name, need: 'email',
    detail: `${i.label} is a domain. To claim ${name} you need a verified email at ${domain} on this Home.` } : null;
}

// ── the whole check ────────────────────────────────────────────────────────────────────────────────────────────
export interface NameCheckDeps {
  rule: DomainRule;
  /** Where this Home's people's names are claimed: on this chain, at the name desk on another, or nowhere reachable. */
  route: 'local' | 'commons' | 'unavailable';
  /** May a name under this ending be claimed on this chain at all? (local route) */
  claimableHere: (tld: string) => boolean;
  /** Is the label held on this chain, under any root a bare host may name? `null` = could not ask. (local route) */
  takenHere: (label: string, tld: string) => Promise<boolean | null>;
  /** The desk's chain's answer for the name, for this owner. (commons route) */
  deskState: (name: string, owner: string | null) => Promise<CommonsNameState>;
  /** Has this owner used their one claim at the desk? The claim path's own question. (commons route, owner known) */
  ownerClaim: (owner: Address, tld: string) => Promise<{ status: number; error: string; detail: string } | null>;
  fetchFn?: typeof fetch;
}

/** Every reason a claim of `<label>.<tld>` (by `owner`, when known) would be refused — the first, in the order asked. */
export async function nameClaimCheck(i: { label: string; tld: string; owner: string | null }, deps: NameCheckDeps): Promise<NameCheck> {
  const { label, tld } = i, name = `${label}.${tld}`;
  const owner = i.owner && /^0x[0-9a-f]{40}$/.test(i.owner.toLowerCase()) && !/^0x0{40}$/.test(i.owner) ? i.owner.toLowerCase() : null;
  const no = (r: { reason: NameCheckReason; detail?: string }) => nameCheckOf(label, name, r.reason, r.detail);
  const form = labelFormRefusal(label) ?? labelReservedRefusal(label, tld);
  if (form) return no(form);
  if (deps.route === 'unavailable') return no({ reason: 'unavailable' });
  if (deps.route === 'local' && !deps.claimableHere(tld)) return no({ reason: 'not_sold' });
  // Public questions that do not wait on each other, asked together and judged in the order written.
  const failed = () => 'failed' as const;
  const [held, domain, prior] = await Promise.all([
    deps.route === 'local' ? deps.takenHere(label, tld).then((t) => (t === null ? 'unknown' : t ? 'taken' : 'available') as CommonsNameState, failed)
      : deps.deskState(name, owner).catch(failed),
    domainRefusal({ label, tld, owner, rule: deps.rule }, deps.fetchFn).catch(failed),
    deps.route === 'commons' && owner ? deps.ownerClaim(owner as Address, tld).catch(failed) : null,
  ]);
  if (held === 'taken' || held === 'target') return no({ reason: 'taken' });
  if (held === 'unclaimable') return no({ reason: 'reserved' });
  if (held === 'mine' || (prior && prior !== 'failed' && prior.error === 'already_claimed')) return no({ reason: 'already_named', ...(prior && prior !== 'failed' ? { detail: prior.detail } : {}) });
  if (domain && domain !== 'failed' && domain.reason !== 'unavailable') return no(domain);
  if (held !== 'available' || domain || prior) return no({ reason: 'unavailable' });
  return nameCheckOf(label, name, null);
}

// ── the endpoint ───────────────────────────────────────────────────────────────────────────────────────────────
async function readDeskName(origin: string, name: string, fetchFn: typeof fetch): Promise<CommonsNameRead | null> {
  try {
    const r = await fetchFn(`${origin}/api/name/${encodeURIComponent(name)}`, { headers: { accept: 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const b = (await r.json()) as { status?: unknown; owner?: unknown; agent?: unknown };
    return typeof b.status === 'string' ? { status: b.status, owner: typeof b.owner === 'string' ? b.owner : null, agent: typeof b.agent === 'string' ? b.agent : null } : null;
  } catch { return null; }
}
// A name held by somebody is not the asker's when nobody asked as an owner: the reading needs an account to compare.
const NOBODY = '0x000000000000000000000000000000000000dead';

/** The deps a deployed Home answers with: its configuration, its chain, its town's naming service. */
export function nameCheckDeps(env: { RPC_URL?: string; NAMING_DOMAIN_RULE?: string; ESTATE_SERVICES_JSON?: string }, fetchFn: typeof fetch = fetch): NameCheckDeps {
  let svc: ReturnType<typeof parseEstateServicesConfig> = null, broken = false;
  try { svc = parseEstateServicesConfig(env.ESTATE_SERVICES_JSON, CHAIN_ID); } catch { broken = true; }
  const routeFor = (tld: string) => broken ? 'unavailable' : personNameRoute(CHAIN_ID, namesRoot()?.chainId, svc ? ({ coin: svc.coin } as unknown as EstateServicesPublic) : null, tld);
  const route = routeFor(NEW_PERSON_TLD);
  const rpcUrl = env.RPC_URL || DEFAULT_RPC_URL;
  return {
    rule: domainRule(env), fetchFn,
    route: route === 'checking' ? 'unavailable' : route,
    claimableHere: (tld) => CLAIMABLE_TLDS.includes(tld),
    takenHere: async (label, tld) => {
      try {
        const naming = new AgentNamingClient({ rpcUrl, chainId: CHAIN_ID, registry: CONTRACTS.agentNameRegistry, universalResolver: CONTRACTS.agentNameUniversalResolver });
        for (const r of [...new Set([tld, ...AGENT_NAME_PARENTS])]) if (await naming.resolveName(`${label}.${r}`)) return true;
        return false;
      } catch { return null; }
    },
    deskState: async (name, owner) => commonsNameState(await readDeskName(svc?.coin.namingUrl ?? TOWN_NAMING_ORIGIN, name, fetchFn), owner ?? NOBODY),
    ownerClaim: async (owner, tld) => {
      const subregistry = svc?.coin.commonsSubregistries[tld] as Address | undefined;
      if (!svc || !subregistry) return { status: 503, error: 'claim_unavailable', detail: 'No desk sells this ending here.' };
      return claimRefusal({ owner, tld, subregistry, commonsChainId: svc.coin.commonsChainId, chainId: CHAIN_ID, localRpc: env.RPC_URL });
    },
  };
}

export function makeNameCheckGet(depsOf: (env: FnContext['env']) => NameCheckDeps = (env) => nameCheckDeps(env as never)) {
  return async ({ request, env }: FnContext): Promise<Response> => {
    const q = new URL(request.url).searchParams;
    const raw = (q.get('name') ?? '').trim().toLowerCase();
    // A full name (`sam.me`) is read as its label; the ending is this Home's, never the caller's.
    const typed = raw.endsWith('.' + NEW_PERSON_TLD) ? raw.slice(0, -NEW_PERSON_TLD.length - 1) : raw;
    // What the claim field would make of it. Anything it had to change was not a label: said as invalid, on the cleaned form.
    const label = suggestedLabel(typed);
    const owner = q.get('owner');
    const check = label !== typed || !label
      ? nameCheckOf(label || typed.slice(0, 63), `${label || typed.slice(0, 63)}.${NEW_PERSON_TLD}`, 'invalid')
      : await nameClaimCheck({ label, tld: NEW_PERSON_TLD, owner }, depsOf(env)).catch(() => nameCheckOf(label, `${label}.${NEW_PERSON_TLD}`, 'unavailable'));
    const res = jsonCors(check, request);
    res.headers.set('cache-control', 'no-store');
    return res;
  };
}
export const onRequestGet = makeNameCheckGet();
export const onRequestOptions = async ({ request }: { request: Request }): Promise<Response> => preflight(request);
