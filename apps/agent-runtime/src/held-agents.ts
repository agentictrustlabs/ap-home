// THE AGENTS A PERSON HOLDS, OF A KIND — for the party that ACTS (the payer of "pay … from my treasury").
//
// `ownAgentsOfType` (@agenticprimitives/context) reads the asker's PRIVATE tier only: her `relationships.data`, through
// her InteractionsDO, under her DEL-001 session leaf. The `ap:charteredUnder` edge on chain was read there only to
// DECORATE those rows with roles (`ap:primaryPayer`) — never to say a treasury is hers. So whenever her private tier could
// not be read (a person's leaf lives 12 h and is re-signed only when she opens her Home; a headless persona session never
// re-signs it), or whenever the steward link reached the Home's KV projection but not her vault (`mergeRelationshipEntry`
// is best-effort), a treasury she chartered, countersigned and marked primary payer was "no treasury" — found live
// 2026-12-02: alice's `alice-dues-fund.treasury` (0x3d1f…), ACTIVE edge, 20 USDC, "You have no treasury to be paying from".
//
// The edge IS the ontology's answer to "whose treasury is this" (`ap:charteredUnder`, bound by IRI in party-roles; the
// rule scripts/charter-treasury-edge.mts states): proposed by the treasury, CONFIRMED by her — her own signature — and
// ACTIVE. `ownedAgentsOfType` already reads it as ownership for the payee side; this reads it for the acting side, over
// HER edges only (she is the edge's object). Two sources answering the same question, unioned, never a fallback chain
// (ADR-0013). No name is compared with anything: the edge's subject is the agent, its object is her.
//
// IT GRANTS NOTHING. A payer found here is spent from only under a mandate its custodian signs, judged on chain.
import { ownAgentsOfType, type PartyLookups } from '@agenticprimitives/context';

export type HeldCandidate = Awaited<ReturnType<typeof ownAgentsOfType>>[number];

/** The provenance source a held agent carries when its only evidence is her ACTIVE `ap:charteredUnder` edge. */
export const CHARTERED_UNDER_SOURCE = 'chartered-under';

/** How to read the modelled marks (`ap:primaryPayer`, `ap:primaryPayee`, by IRI) on the ACTIVE edge between one of hers and
 *  her. The chartered reader reads marks only when IT sees two or more edges — but the choice the decision plane settles is
 *  over the UNION, so one chartered treasury beside one vault-only treasury left her declared payer unread and asked her. */
export interface HeldOptions { rolesOf?: (agent: string) => Promise<readonly string[]> }

/** Her agents of `type`: her private tier's rows, then every ACTIVE `ap:charteredUnder` edge she is the object of. */
export async function heldAgentsOfType(subject: string, type: string, lookups: PartyLookups, opts: HeldOptions = {}): Promise<HeldCandidates> {
  const me = subject.toLowerCase();
  const own = await ownAgentsOfType(me, type, lookups).catch(() => [] as HeldCandidate[]);
  // WHAT COULD NOT BE LOOKED AT — her own records (refused) and the edges naming her (unreadable, or past the scan bound).
  // A list with a gap is never "all of hers": the caller asks rather than picks, and never says "none" (review A-1, A-2).
  const gaps: string[] = [];
  const unread = await privateTierUnreadable(me, lookups);
  if (unread) gaps.push(`your own records could not be read (${unread})`);
  let chartered: Awaited<ReturnType<NonNullable<PartyLookups['charteredAgents']>>> = [];
  try { chartered = (await lookups.charteredAgents?.(me, type)) ?? []; } catch { gaps.push('the edges naming you on chain could not be read'); }
  const scan = (chartered as { scanned?: { read: number; of: number; failed?: boolean } }).scanned;
  if (scan?.failed) gaps.push('the edges naming you on chain could not be read');
  else if (scan && scan.read < scan.of) gaps.push(`only the first ${scan.read} of the ${scan.of} edges naming you on chain could be enumerated`);
  const seen = new Set(own.map((c) => c.agent.toLowerCase()));
  const out: HeldCandidate[] = [...own];
  for (const c of chartered) {
    const agent = String(c.agent ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(agent) || seen.has(agent)) continue;
    seen.add(agent);
    out.push({
      agent,
      label: c.name ?? `${type} · ${agent.slice(0, 8)}…${agent.slice(-4)}`,
      ...(c.name ? { name: c.name } : {}),
      ...(c.roles?.length ? { roles: c.roles } : {}),
      provenance: { tier: 'public', source: CHARTERED_UNDER_SOURCE, subject: me, match: 'own-agent' },
    });
  }
  // A CHOICE ⇒ the marks matter. Read only on agents whose edge is known ACTIVE (they came back from the chartered read).
  if (out.length > 1 && opts.rolesOf) {
    const active = new Set(chartered.map((c) => String(c.agent ?? '').toLowerCase()));
    for (let i = 0; i < out.length; i++) {
      const c = out[i]!;
      if (c.roles?.length || !active.has(c.agent.toLowerCase())) continue;
      const roles = await opts.rolesOf(c.agent.toLowerCase()).catch(() => [] as readonly string[]);
      if (roles.length) out[i] = { ...c, roles };
    }
  }
  return Object.defineProperty(out, 'gaps', { value: gaps, enumerable: false }) as HeldCandidates;
}

/** Her held agents, with what could NOT be looked at (`gaps`, non-enumerable: empty ⇒ the list is all of them). */
export type HeldCandidates = HeldCandidate[] & { readonly gaps: readonly string[] };

/** The words for where a held agent was found, appended to the package's hint (which has none for the edge). */
export function heldHint(c: HeldCandidate, base: string): string {
  return c.provenance.source === CHARTERED_UNDER_SOURCE ? `${base} · chartered under you, on chain` : base;
}

/**
 * A TYPED NAME (or address) SHE WROTE for the acting party, that is one of hers by the edge. Exact name resolution, then
 * membership in `heldAgentsOfType` — the public name alone is NOT the evidence (spec 445 §3.6 keeps a bare public name a
 * question); the edge she countersigned is. Null ⇒ not hers by any record, and the caller asks as before.
 */
export async function heldByName(subject: string, raw: string, types: readonly string[], lookups: PartyLookups, opts: HeldOptions = {}): Promise<HeldCandidate | null> {
  const said = raw.trim().toLowerCase();
  if (!said) return null;
  const addr = /^0x[0-9a-f]{40}$/.test(said) ? said : said.includes('.') && lookups.resolveName ? ((await lookups.resolveName(said).catch(() => null)) ?? '').toLowerCase() : '';
  if (!/^0x[0-9a-f]{40}$/.test(addr)) return null;
  for (const type of types) {
    if (type === 'me') continue;
    const hit = (await heldAgentsOfType(subject, type, lookups, opts)).find((c) => c.agent.toLowerCase() === addr);
    if (hit) return hit;
  }
  return null;
}

/** Why her own tier could not answer, when it could not — so "you have none" is never said about records nobody read. */
export async function privateTierUnreadable(subject: string, lookups: PartyLookups): Promise<string | null> {
  const status = (lookups as { readSubjectRecordStatus?: (s: string, r: string) => Promise<{ ok: boolean; needsEnable?: boolean; error?: string }> }).readSubjectRecordStatus;
  if (!status) return null;
  const st: { ok: boolean; needsEnable?: boolean; error?: string } = await status(subject.toLowerCase(), 'relationships.data').catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
  if (st.ok) return null;
  if (st.needsEnable) return 'storage is not enabled for your agent';
  return /session_leaf_required/.test(st.error ?? '') ? 'your agent’s signing session has expired — open your Home to renew it' : (st.error ?? 'the read failed').slice(0, 160);
}
