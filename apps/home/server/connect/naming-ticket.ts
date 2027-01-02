// POST /connect/naming/ticket — the estate's NAMING GATE (ap-town spec 431 §4, step 4). A signed-in person asks for a
// ticket to buy `<label>.<tld>` for `owner`, paid by `payer` (their treasury). The gate:
//   1. prices the name with the package's function (the chain checks the same number);
//   2. applies the DOMAIN RULE: if `<label>.com` or `<label>.org` exists in DNS, the label is somebody's and the
//      person must name a verified email at that domain on THIS Home (the email facet points at their agent);
//   3. signs a ClaimTicketV1 (EIP-712, under the priced subregistry's domain) with the gate key.
// The ticket carries the label, the owner, the payer, the price and the DOMAIN (as a hash) — never the email. The
// chain enforces the ticket; the gate decides nothing about authority, only whether this Home vouches for the claim.
import { claimRefusal } from '../_lib/commons-claim';
import { domainRefusal, domainRule, labelFormRefusal } from './name-check';
import { commonsPriceOf } from '../_lib/commons-price';
import { CLAIM_TICKET_TYPES, claimTicketDomain, priceOf, toCoinUnits, namehash, validateTypedClaim, type ClaimTicketV1, type DerivedTypeRecord } from '@agenticprimitives/agent-naming';
import { AgentNamingClient } from '../../src/lib/rooted-naming';
import { keccak256, toBytes, zeroHash, type Address, type Hex } from 'viem';
import { gateSigner, type GateEnv } from '../_lib/estate-gate';
import { readEmailFacet } from '../../src/lib/kv-indexer';
import { CHAIN_ID, PRICED_SUBREGISTRIES } from '../../src/lib/chain';
import { demoPersonaFor } from '../_lib/demo-custody';
import { CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { getServer, ownIssuer, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { sessionCustodies } from '../_lib/session-custody';
import { importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { parseEstateServicesConfig } from '../../src/lib/estate-services';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...cors } });
export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

/** The owner's declared `atl:agentType` record, read from the profile resolver (spec 346 §2.3). A read that fails is
 *  null — and a null record is refused below, never treated as "any type". */
async function readOwnerType(env: { RPC_URL?: string }, owner: Address): Promise<DerivedTypeRecord | null> {
  try {
    return await new AgentNamingClient({
      rpcUrl: env.RPC_URL || DEFAULT_RPC_URL, chainId: CHAIN_ID,
      registry: CONTRACTS.agentNameRegistry, universalResolver: CONTRACTS.agentNameUniversalResolver, profileResolver: CONTRACTS.agentProfileResolver,
    }).readDerivedType(owner);
  } catch { return null; }
}

const TICKET_TTL_S = 15 * 60;
// The label's form and the domain rule are the naming service's own (name-check.ts), which the public check runs too:
// what a ticket is refused for here, `GET /connect/name-check` says beforehand. Re-exported for this file's callers.
export { dnsExists, dnsProves, domainRule, domainTakenBody, exactDomainCheck, protectingDomain, type DomainRule } from './name-check';

/** `nathan@mail.ibm.com` is at `ibm.com`; `nathan@ibm.com.evil` is not. */
export const emailAtDomain = (email: string, domain: string): boolean => {
  const at = email.toLowerCase().lastIndexOf('@');
  if (at < 0) return false;
  const host = email.slice(at + 1).toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
};

export interface TicketEnv extends GateEnv { AUTH_CODES: Parameters<typeof readEmailFacet>[0]; DEMO_SSO_AUD?: string; ESTATE_SERVICES_JSON?: string }

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const e = env as unknown as TicketEnv;
  let gate: Awaited<ReturnType<typeof gateSigner>>;
  try { gate = await gateSigner(e, 'naming'); } catch (err) { return json({ error: 'gate_unavailable', detail: `This Home's gate in the estate's key vault could not be reached: ${String((err as Error).message).slice(0, 160)}` }, 503); }
  if (!gate) return json({ error: 'gate_unconfigured', detail: 'This Home has no naming gate, so it cannot vouch for a purchase.' }, 503);
  // The priced subregistries and the chain come from the deployment this Home is built against (NEXT_PUBLIC_CONTRACTS_JSON).
  let subregistries = PRICED_SUBREGISTRIES as Record<string, string | undefined>;
  let chainId = CHAIN_ID;

  // Who is asking: a signed-in agent (the person).
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return json({ error: 'unauthorized' }, 401);
  const { jwks } = await getServer(env);
  const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: e.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (!v.ok) return json({ error: 'unauthorized' }, 401);
  const person = (v.session.sub as string).split(':').pop()!.toLowerCase() as Address;

  // `custodian` in the body is IGNORED (audit 2026-12-02 H-15): custodians are public, so a named one proves nothing.
  const body = (await request.json().catch(() => ({}))) as { label?: string; tld?: string; owner?: string; payer?: string; email?: string; preview?: boolean; child?: boolean; desk?: boolean; declares?: boolean };
  const label = (body.label ?? '').trim().toLowerCase();
  const tld = (body.tld ?? '').trim().toLowerCase();
  const owner = (body.owner ?? '').toLowerCase() as Address;
  let payer = (body.payer ?? '').toLowerCase() as Address;
  // THE COMMONS NAME DESK (spec 460 §0b′): a name paid in APrim — by the estate at the moment of paying, or by the
  // person from APrim they hold — is claimed on AP Commons by `CommonsNameDesk`, which is the ticket's PAYER. The
  // ticket is signed under the Commons subregistry's domain. Only when this Home's estate-services config names
  // that subregistry; without the config this mode does not exist (spec 460 §0d) and the request is refused.
  if (body.desk === true) {
    let svc;
    try { svc = parseEstateServicesConfig(e.ESTATE_SERVICES_JSON, CHAIN_ID); } catch (err) { return json({ error: 'config_invalid', detail: (err as Error).message }, 503); }
    if (!svc) return json({ error: 'not_priced', detail: 'This Home does not sell names through the Commons desk.' }, 400);
    subregistries = svc.coin.commonsSubregistries as Record<string, string | undefined>;
    chainId = svc.coin.commonsChainId;
    payer = svc.coin.desk;
  }
  const badLabel = labelFormRefusal(label);
  if (badLabel) return json({ error: badLabel.error, detail: badLabel.detail }, badLabel.status);
  const subregistry = subregistries[tld] as Address | undefined;
  if (!Object.hasOwn(subregistries, tld) || !subregistry) return json({ error: 'not_priced', detail: `.${tld} is not a purchased ending on this chain.` }, 400);
  if (!/^0x[0-9a-f]{40}$/.test(owner) || !/^0x[0-9a-f]{40}$/.test(payer)) return json({ error: 'bad_party' }, 400);
  // NAMING IS A CUSTODY ACT, not an authorization (owner, 2026-10-06): a name is claimed by the agent's own
  // custodian, who signs the operation. So the one question here is "does this session's credential custody the
  // owner?", answered by the owner's account on chain (`isCustodian` / `hasPasskey`) — never by a delegation, a
  // relationship record or a claim in the request. The credential is the one the VERIFIED SESSION names (a demo
  // persona's session names its seeded custodian EOA), never one in the body (audit 2026-12-02 H-15) — and the
  // question is asked for the session's OWN agent too: a login-grade session names no custody credential, and a
  // credential since removed from the account custodies nothing now (H-15 review).
  // The questions below do not wait for each other's answer, so they are asked together (Ring 0 spec 466 L27). Each is
  // public and is judged in the order written: the first refusal is the one given, and nothing is signed before all pass.
  const name = `${label}.${tld}`;
  const localRpc = (env as { RPC_URL?: string }).RPC_URL;
  const childPreview = body.preview === true && body.child === true;
  const rule = domainRule(e as { NAMING_DOMAIN_RULE?: string });
  const asked = {
    claim: body.desk === true && !childPreview ? claimRefusal({ owner, tld, subregistry, commonsChainId: chainId, chainId: CHAIN_ID, localRpc }) : null,
    type: childPreview ? null : readOwnerType({ RPC_URL: localRpc }, owner),
    price: body.desk === true ? commonsPriceOf({ subregistry, label, commonsChainId: chainId, chainId: CHAIN_ID, localRpc }) : null,
    // The domain rule, as the public check runs it (name-check.ts `domainRefusal`): the holder's proof counts for this owner.
    domain: domainRefusal({ label, tld, owner, rule }),
  };
  for (const answer of Object.values(asked)) answer?.catch(() => undefined); // each is awaited, and its failure met, where it is judged
  const yours = await sessionCustodies(env as never, v.session, token, resolveOrigin(request, env), owner);
  if (!yours) return json({ error: 'not_yours', detail: 'A name is claimed by its agent’s custodian. This session’s credential does not custody that agent.' }, 403);

  // THE SUFFIX NAMES THE OWNER'S TYPE (spec 346 §2.3; audit 2026-12-02 P8-6): the owner's on-chain `atl:agentType`
  // must be the type `.<tld>` names. An undeclared type is refused (the purchase declares it first); a preview, which
  // signs nothing, says so instead.
  // A CHILD PREVIEW (charter-and-buy): the agent the name is for does not exist yet, so the page previews with its
  // custodying person as owner — the domain rule is proven by that person either way. The person's own type says
  // nothing about the child's, so it is not compared; the preview signs nothing, and the real ticket, asked for the
  // chartered child, meets the type rule in full. Only a preview may say `child`.
  let undeclared = false;
  if (body.desk === true && !childPreview) {
    const refused = await asked.claim;
    if (refused) return json({ error: refused.error, detail: refused.detail }, refused.status);
  }
  if (!childPreview) {
    const typed = await asked.type;
    if (!typed) return json({ error: 'type_unreadable', detail: 'This agent’s type could not be read from the chain just now; try again in a moment.' }, 503);
    const violations = validateTypedClaim({ name: `${label}.${tld}`, subject: { agentType: typed.agentType, serviceRole: typed.serviceRole, agentSubtype: typed.agentSubtype } });
    undeclared = typed.agentType === null;
    if (!undeclared && violations.length > 0) {
      return json({ error: 'type_mismatch', detail: `.${tld} names a different kind of agent than this one (${typed.agentType}).`, violations: violations.map((x) => x.code) }, 403);
    }
    // A FIRST `.me` NAME AT THE DESK (Ring 0 spec 466 L25): the person's own agent may ask for a ticket with `declares`,
    // which says the declaration goes in the same all-or-nothing operation as the payment, so the type is on chain no
    // later than the name is paid for. Only the owner themself, only `.me`, only a type never declared: a different
    // declared type is refused above, and every other ending still declares first. A browser that leaves the
    // declaration out holds a name that names its own agent wrongly to nobody: readers refuse a typed name whose
    // owner declared no type (`verifyTypedName`: type_undeclared).
    const declaresWithPayment = body.declares === true && body.desk === true && tld === 'me' && owner === person;
    if (undeclared && !body.preview && !declaresWithPayment) return json({ error: 'type_undeclared', need: 'declare', detail: `This agent has not declared its type; declare it as the kind .${tld} names, then ask again.` }, 409);
  }

  // The price: a town's own priced ending, from the package's table (its contract's numbers); a Commons desk name, from
  // the Commons registrar itself (commons-price.ts — the federation sets those, and the claim reverts on any other).
  let price: number;
  let priceUnits: bigint;
  if (body.desk === true) {
    try { priceUnits = (await asked.price)!; }
    catch (err) { return json({ error: 'price_unreadable', detail: `AP Commons' price for ${label}.${tld} could not be read just now: ${String((err as Error).message).slice(0, 160)}` }, 503); }
    price = Number(priceUnits) / 1e6;
  } else {
    try { price = priceOf(label, tld)!; } catch (err) { return json({ error: 'bad_label', detail: String((err as Error).message) }, 400); }
    priceUnits = toCoinUnits(price);
  }

  // THE ESTATE'S OWN DEMO PERSONAS keep their handles (spec 445, the generation-4 re-charter). `alice`, `bob`, … are
  // registered .com/.org domains, so the rule below refuses them — but each is the handle of a persona whose key THIS
  // Home holds, the label every relying demo and document names, and was held on chain before the rule existed. The
  // exemption is exactly that and nothing wider: the signed-in session IS that roster persona, the label IS its handle,
  // and the owner is the persona's own agent. Any other person, label or owner meets the rule unchanged.
  const ownHandle = (() => {
    const p = demoPersonaFor(env, person);
    return !!p && p.handle.toLowerCase() === label && owner === person;
  })();
  // The domain rule. Under `label` its refusal names the domain a verified email answers; every other refusal stands.
  const ruled = ownHandle ? null : await asked.domain;
  if (ruled && !ruled.domain) return json({ error: ruled.error, detail: ruled.detail, ...(ruled.name ? { name: ruled.name } : {}) }, ruled.status);
  const domain = ruled?.domain ?? null;
  if (domain) {
    const email = (body.email ?? '').trim();
    if (!email) return json({ error: 'domain_protected', domain, detail: `${label} is a domain. To claim ${label}.${tld} you need a verified email at ${domain} on this Home.`, need: 'email' }, 402);
    if (!emailAtDomain(email, domain)) return json({ error: 'domain_protected', domain, detail: `${email} is not an address at ${domain}.`, need: 'email' }, 402);
    const facet = await readEmailFacet(e.AUTH_CODES, email);
    const facetAgent = (facet ?? '').split(':').pop()?.toLowerCase();
    if (!facetAgent || (facetAgent !== person && facetAgent !== owner)) {
      return json({ error: 'domain_protected', domain, detail: `${email} is not a verified email on this Home. Add it under Security, verify the code, then come back.`, need: 'verify' }, 402);
    }
  }

  // A preview runs every check and signs nothing — what the purchase card shows before the person presses Buy.
  if (body.preview) return json({ ok: true, preview: true, subregistry, price, domain, ...(undeclared ? { declare: true } : {}) });

  const ticket: ClaimTicketV1 = {
    parentNode: namehash(tld) as Hex, label, owner, payer,
    price: priceUnits, domain: domain ? keccak256(toBytes(domain)) : zeroHash,
    expiry: BigInt(Math.floor(Date.now() / 1000) + TICKET_TTL_S),
    nonce: keccak256(toBytes(`${subregistry}:${label}:${owner}:${Date.now()}:${crypto.randomUUID()}`)),
  };
  const signature = await gate.signTypedData({ domain: claimTicketDomain(chainId, subregistry), types: CLAIM_TICKET_TYPES, primaryType: 'ClaimTicket', message: ticket });
  return json({
    ok: true, subregistry, gate: gate.address, price, domain, ...(undeclared ? { declare: true } : {}),
    ticket: { ...ticket, price: ticket.price.toString(), expiry: ticket.expiry.toString() },
    signature,
  });
};
