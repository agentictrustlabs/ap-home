// THE `issuer` STEP'S DECISIONS (spec 461 §8.2 "Estate to issuers") — pure, so they are tested (issuer.test.mts)
// without a key vault, a chain or a Home. run.mts reads the world, asks these what is left, does only that, and
// reports what these say.
//
// WHO ISSUES. Spec 461 §8.2 names "the organization agent and the connect service agent". A one-click estate has no
// organization agent: its organizations are made later, by its people, and they become issuers through the steward
// act `issuer.accredit` (§8.2 "Later issuers"). What it does have:
//   interactions  salt 0, a SERVICE agent — the one the Home's connect surface names (NEXT_PUBLIC_INTERACTIONS_SERVICE_SA)
//                 and the one that answers for the Home's connect badges (demo-person, email-connected: spec 462 §3);
//   harness       salt 1, the working agent that acts under a person's mandate — it acts FOR people, never vouches;
//   estate        salt 2, the estate agent — the ACCREDITOR of its issuers (§8.2 step 4), so not one of them;
//   treasury      salt 3, holds the estate's coin;  registry  salt 4, the AIMS statement's subject.
// So the issuer is the interactions service agent: the connect service agent the spec intends, on the estate that
// exists. It is typed `service` on chain (I7: an issuer is an organization or a service, never a person).
//
// WHAT IS DONE, IN ORDER (each skipped when the world already shows it):
//   keys         the two P-256 issuing keys in the estate's key vault (one per facet suite)
//   caller       the issuer caller, confined to those keys and to ES256_STATUS_SHA256 only
//   agent-type   the issuer agent's atl:agentType = service
//   facets       each facet document signed by the issuer agent (through the vault) and anchored by it
//   declare      the published issuer (agent, facets, anchors — public data) in the estate's declaration, which
//                derives the runtime's ISSUER setting
//   runtime      the runtime deployed with that setting (and the issuer caller's token, when there is one)
// and then the CHECK, which decides the step's state: the DID document resolves at the Home and matches the chain, and
// every status list is signed by its facet and fresh.

import { ESTATE_ISSUER_SUITES, type EstateIssuerSuite } from '../../apps/shared/src/estate-issuer-names.ts';

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** The agent that issues for a one-click estate, and why (see the header). Throws when the estate has none yet. */
export function issuerAgentOf(d: { agents?: Record<string, string | undefined> }): { agent: `0x${string}`; role: 'interactions' } {
  const a = d.agents?.interactions;
  if (!a || !ADDR.test(a)) throw new Error('the estate has no interactions service agent — the agents step makes it first');
  return { agent: a.toLowerCase() as `0x${string}`, role: 'interactions' };
}

export type FacetState = 'none' | 'signed' | 'anchored';

/** What the step read before acting. */
export interface IssuerObserved {
  /** Issuing keys the key vault already holds, by suite. */
  keys: Partial<Record<EstateIssuerSuite, string>>;
  /** The issuer caller is bound. */
  caller: boolean;
  /** The key service refused the caller (its words) — the step goes on without it and says so. */
  callerBlocked?: string;
  /** The issuer agent's atl:agentType is `service`. */
  agentTyped: boolean;
  /** Each facet, as the chain and the declaration show it. */
  facets: Partial<Record<EstateIssuerSuite, FacetState>>;
  /** The declaration's issuer document is the one the live facets make. */
  declared: boolean;
  /** The runtime runs with the declared issuer (its settings were deployed since). */
  deployed: boolean;
  /** The issuer caller's token is installed on the runtime. */
  tokenInstalled: boolean;
}

export type IssuerWork = 'keys' | 'caller' | 'agent-type' | `sign:${EstateIssuerSuite}` | `anchor:${EstateIssuerSuite}` | 'declare' | 'token' | 'deploy-runtime';

/** What is left to do, in order. Empty when everything is in place: the step then only checks. */
export function issuerWork(o: IssuerObserved): IssuerWork[] {
  const work: IssuerWork[] = [];
  if (ESTATE_ISSUER_SUITES.some((s) => !o.keys[s])) work.push('keys');
  // A caller the key service refused is not retried within one run: the refusal is the report.
  if (!o.caller && !o.callerBlocked) work.push('caller');
  if (!o.agentTyped) work.push('agent-type');
  for (const s of ESTATE_ISSUER_SUITES) {
    const f = o.facets[s] ?? 'none';
    if (f === 'none') work.push(`sign:${s}`);
    if (f !== 'anchored') work.push(`anchor:${s}`);
  }
  const facetsChange = work.some((w) => w.startsWith('sign:') || w.startsWith('anchor:'));
  if (!o.declared || facetsChange) work.push('declare');
  const tokenChange = o.caller && !o.tokenInstalled;
  if (tokenChange) work.push('token');
  if (!o.deployed || !o.declared || facetsChange || tokenChange) work.push('deploy-runtime');
  return work;
}

/** A published facet in the declaration, as far as the re-run cares: which key it binds and when it began. */
export interface DeclaredFacet { suite: string; document: { facet: { validFrom: string; publicKeyJwk?: Record<string, unknown> } } }

/**
 * The `validFrom` to build a facet with. A facet already declared for THE SAME KEY keeps its own, so a re-run rebuilds
 * the same document — the same digest, the same anchor — instead of a second facet for one key. A new key (or none
 * declared) starts now.
 */
export function facetValidFrom(declared: readonly DeclaredFacet[] | undefined, suite: EstateIssuerSuite, jwk: { x: string; y: string }, now: Date): string {
  const d = declared?.find((f) => f.suite === suite);
  const k = d?.document.facet.publicKeyJwk as { x?: string; y?: string } | undefined;
  return d && k?.x === jwk.x && k?.y === jwk.y ? d.document.facet.validFrom : now.toISOString();
}

/** What the check found. */
export interface IssuerCheck {
  did: string;
  /** The served DID document against the chain: `verifyIssuerDidDocument`. */
  document: { ok: true } | { ok: false; reason: string };
  /** Each status list, fetched from the Home and verified against its facet (signed by it, within 48 h). */
  lists: Array<{ url: string; ok: true; entries: number } | { url: string; ok: false; reason: string }>;
  /** The key service could not bind the issuer caller (its words), when it could not. */
  callerBlocked?: string;
}

/** The step's state from its check. Done only when the document matches the chain and every list is signed and
 *  fresh. A key service that cannot yet sign lists is WAITING (the build goes on; `build again` finishes it) — never
 *  done, and never a fallback signer. Anything else that is wrong fails the step with what was wrong. */
export function issuerOutcome(c: IssuerCheck): { state: 'done' | 'waiting' | 'failed'; detail: string } {
  if (!c.document.ok) return { state: 'failed', detail: `${c.did}: the DID document the Home serves does not match the chain (${c.document.reason})` };
  const bad = c.lists.filter((l): l is { url: string; ok: false; reason: string } => !l.ok);
  const small = c.lists.filter((l) => l.ok && l.entries < 131_072);
  if (small.length) return { state: 'failed', detail: `${small.map((l) => l.url).join(', ')}: fewer than 131,072 entries (S1)` };
  if (!bad.length && !c.callerBlocked && (c.lists.length !== 3 || new Set(c.lists.map(l => l.url)).size !== 3))
    return { state: 'failed', detail: 'expected distinct revocation, suspension and token lists' };
  if (!bad.length && !c.callerBlocked) return { state: 'done', detail: `${c.did} · ${c.lists.length} status lists signed and fresh` };
  if (c.callerBlocked) return { state: 'waiting', detail: `${c.did} resolves and matches the chain; its status lists wait for the key service — ${c.callerBlocked}` };
  if (!c.lists.length) return { state: 'failed', detail: `${c.did}: no status lists to check` };
  const signer = bad.filter((l) => /status_signer_unavailable|issuance evidence|ES256_STATUS_SHA256|signing purpose/i.test(l.reason));
  if (signer.length === bad.length) return { state: 'waiting', detail: `${c.did} resolves and matches the chain; its status lists are not signed yet — ${bad[0]!.reason}` };
  return { state: 'failed', detail: `${c.did}: ${bad.map((l) => `${l.url} ${l.reason}`).join('; ').slice(0, 300)}` };
}
