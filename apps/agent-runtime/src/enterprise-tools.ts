// THE ENTERPRISE BEHIND A PERSON'S AGENT — spec 397 W2. Two capabilities every agent here offers when a registry is
// configured: FIND (an ARD search at the registry, planned deterministically from the person's intent — the registry
// finds and points, it never invokes) and ENGAGE (one message to a discovered agent, sent by THIS agent as the asker
// under the asker's standing: the subject-routed ask of spec 366 with the target planning for itself). What an outside
// agent says is an observation with its source named (spec 379) — never a record of ours, never authority. Neither
// capability spends anything: a discovered agent that would ACT parks the act for ITS steward (spec 374).
import type { ToolSpec, ToolInvoker } from '@agenticprimitives/orchestration';
import { resolveAgentCard } from '@agenticprimitives/a2a/standard';
import { cardOfName, type ExternalAgentDeps } from './external-agent.js';

export const DISCOVERY_FIND_CAPABILITY = 'discovery.agents.find' as const;
export const ENGAGEMENT_INVOKE_CAPABILITY = 'engagement.agent.invoke' as const;
export const DISCOVERY_INSPECT_CAPABILITY = 'discovery.agent.inspect' as const;

export const DISCOVERY_FIND_TOOL: ToolSpec = {
  id: DISCOVERY_FIND_CAPABILITY,
  // Audit P4-3 — the run's `intent` words leave for the public registry: outbound, parked after untrusted content.
  outbound: true,
  // Every way a person asks for the LIST ITSELF. `foundIsNotAsked` (admission) reads these: a sentence carrying none of
  // them is a question the found agent is to answer, and a plan that stops at the find continues into the engagement.
  answers: ['who offers', 'find a ministry', 'find an agent that', 'who can', 'who teaches', 'find services', 'discover', 'is there an agent', 'which agents', 'list the agents', 'what agents'],
  verbs: ['find', 'discover'],
  description:
    'FINDS AGENTS IN THE PUBLIC REGISTRY BY WHAT THE PERSON WANTS — a ministry with a study on a doctrine, a service that '
    + 'offers a capability, a publisher on a subject. The registry searches its entries (public, on-chain-anchored facts) '
    + 'and answers with matching agents: name, description, declared capabilities, card, relevance. Use it BEFORE '
    + 'engagement.agent.invoke when the ask names a kind of agent rather than a specific one. It reads only; it authorizes '
    + 'nothing. Args: intent (what the person wants, in their words), capability (optional: a capability id, or a WORD the '
    + 'registry resolves to one it knows, e.g. "study plans" — an unknown word is refused with the reason, never widened), '
    + 'language (optional BCP-47 tag), limit (default 5, max 25).',
  inputSchema: {
    type: 'object',
    properties: {
      intent: { type: 'string', description: 'What the person wants, in their words (e.g. "a study on justification")' },
      capability: { type: 'string', description: 'A capability id or word to filter by (optional)' },
      language: { type: 'string', description: 'A BCP-47 language tag (optional)' },
      limit: { type: 'integer', description: 'How many to return (default 5, max 25)' },
    },
    required: ['intent'],
  },
  establishes: 'lookup',
};

export const ENGAGEMENT_INVOKE_TOOL: ToolSpec = {
  id: ENGAGEMENT_INVOKE_CAPABILITY,
  // Audit P4-3 — its arguments leave this run for another party: after untrusted content the loop parks it for a
  // confirmation bound to what would leave (RUN-4), as external.agent.ask.
  outbound: { partyArg: 'agent' },
  answers: ['ask them', 'engage', 'what does the ministry say'],
  // The imperatives that name an engagement (spec 379's rule for a read that claims a verb): "ask ligonier.svc for …"
  // is an instruction, and this read IS what was instructed — sending the words to that agent discharges it.
  verbs: ['engage', 'ask', 'consult'],
  description:
    'ENGAGES A DISCOVERED AGENT: sends the person\'s words, as them, to another agent — one discovery.agents.find returned '
    + '(its name or address) or one the person named — and returns that agent\'s own answer, made under ITS OWN playbook '
    + 'from its own catalog or records (a study plan with links, a reading list, what it offers). Use it for "ask Ligonier for '
    + 'a six-week plan", "what does missio-nexus.org offer on prayer". The answer is that agent\'s, with its source named; '
    + 'it is never a record of ours. If the other agent needs its own steward\'s authority, it says so and the ask waits '
    + 'there. Args: agent (the name — ligonier.svc — or 0x address, as discovery returned it), message (what to ask, in the '
    + 'person\'s words, complete — the other agent sees only this).',
  inputSchema: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'The other agent\'s name (ligonier.svc) or 0x address' },
      message: { type: 'string', description: 'The ask, complete and in the person\'s words' },
      // Private-scripture W4 — a planned engagement (an app's plan, never the planner's guess) may name the other agent's
      // SKILL and its arguments, and ask this agent to present the person's matching credential with them (`proof`).
      skill: { type: 'string', description: 'Optional: the other agent\'s skill id to run (as its card lists it)' },
      args: { type: 'object', description: 'Optional: that skill\'s arguments' },
      proof: { type: 'boolean', description: 'Optional: present the person\'s credential the other agent\'s card asks for' },
    },
    required: ['agent', 'message'],
  },
  // A READ (spec 379): what the other agent said is an observation; an engagement never establishes that anything
  // was done here — Ring-0's validator holds the contract to the same rule (an informational skill establishes lookup).
  establishes: 'lookup',
};

export interface ArdSearchBody { query: { text: string; filter?: Record<string, string[]> }; pageSize: number; federation: 'none' }

/** DETERMINISTIC: the person's words become ONE registry query, reproducible by a reviewer. No model plans it. */
export function planFind(args: Record<string, unknown>): { body: ArdSearchBody; refused?: string } {
  const intent = String(args.intent ?? '').trim();
  const capability = String(args.capability ?? '').trim();
  const lang = String(args.language ?? '').trim().toLowerCase();
  const n = Number(args.limit);
  const limit = Number.isInteger(n) && n >= 1 ? Math.min(n, 25) : 5;
  if (lang && !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(lang)) return { body: { query: { text: '' }, pageSize: limit, federation: 'none' }, refused: `language must be a BCP-47 tag (got “${args.language}”)` };
  if (!intent && !capability) return { body: { query: { text: '' }, pageSize: limit, federation: 'none' }, refused: 'say what the person wants (intent), a capability, or both — the registry needs a question' };
  const filter: Record<string, string[]> = {};
  if (capability) filter.capabilities = [capability];
  if (lang) filter['ap:language'] = [lang];
  return { body: { query: { text: intent || capability, ...(Object.keys(filter).length ? { filter } : {}) }, pageSize: limit, federation: 'none' } };
}

export interface FoundAgent {
  agent: string | null; name: string | null; displayName: string; description?: string; capabilities: string[];
  card: string | null; website: string | null; agentType?: string; registryStatus?: string; relevance: number | null;
  evidence?: unknown;
}

export interface EnterpriseDeps {
  /** The registry's origin (`ARD_REGISTRY_ORIGIN`); absent ⇒ the find tool is not offered at all. */
  registryOrigin?: string;
  fetch?: typeof fetch;
  nameOf?: (address: string) => Promise<string | null>;
}

/** The ONE mechanism (ADR-0013): the registry's ARD `POST /search`. A registry error is the tool's refusal, in its words. */
export function discoveryFindInvoker(deps: EnterpriseDeps): ToolInvoker {
  return async (_toolId, args) => {
    const origin = (deps.registryOrigin ?? '').replace(/\/$/, '');
    if (!/^https?:\/\//.test(origin)) return { refused: 'no agent registry is configured for this deployment' };
    const plan = planFind(args);
    if (plan.refused) return { refused: plan.refused };
    const url = `${origin}/search`;
    let res: Response;
    try { res = await (deps.fetch ?? fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(plan.body) }); }
    catch (e) { return { refused: `the registry at ${origin} could not be reached: ${e instanceof Error ? e.message : String(e)}`, query: plan.body }; }
    const out = (await res.json().catch(() => null)) as { results?: Array<Record<string, unknown>>; error?: unknown; 'ap:capabilityResolution'?: { requested: string; resolvedTo: string | null; because: string; candidates: string[] }; 'ap:capabilityIdsFromText'?: string[] } | null;
    if (!res.ok || !out) return { refused: `the registry answered ${res.status}${out?.error ? `: ${typeof out.error === 'string' ? out.error : JSON.stringify(out.error).slice(0, 160)}` : ''}`, query: plan.body };
    const rows = Array.isArray(out.results) ? out.results : [];
    const agents: FoundAgent[] = await Promise.all(rows.map(async (e) => {
      const agent = typeof e['ap:canonicalAgentId'] === 'string' ? (e['ap:canonicalAgentId'] as string).toLowerCase() : null;
      const name = agent && deps.nameOf ? await deps.nameOf(agent).catch(() => null) : null;
      return {
        agent, name,
        displayName: String(e.displayName ?? e.identifier ?? ''),
        ...(typeof e.description === 'string' ? { description: e.description } : {}),
        capabilities: Array.isArray(e.capabilities) ? e.capabilities.map(String) : [],
        card: typeof e.url === 'string' ? e.url : null,
        website: typeof e['ap:siteUrl'] === 'string' ? (e['ap:siteUrl'] as string) : null,
        ...(typeof e['ap:agentType'] === 'string' ? { agentType: e['ap:agentType'] as string } : {}),
        ...(typeof e['ap:registryStatus'] === 'string' ? { registryStatus: e['ap:registryStatus'] as string } : {}),
        relevance: typeof e.score === 'number' ? e.score : null,
        ...(e['ap:trustEvidence'] ? { evidence: e['ap:trustEvidence'] } : {}),
      };
    }));
    const resolution = out['ap:capabilityResolution'];
    return {
      agents,
      query: plan.body,
      referral: { registry: url },
      // Spec 349 §2 — how the registry read the capability word (or why it could not); the text's ids when any.
      ...(resolution ? { capabilityResolution: resolution } : {}),
      ...(out['ap:capabilityIdsFromText']?.length ? { capabilityIdsFromText: out['ap:capabilityIdsFromText'] } : {}),
      interpretation: `asked the registry at ${origin} for “${plan.body.query.text}”${plan.body.query.filter?.capabilities ? ` with capability ${plan.body.query.filter.capabilities.join(', ')}` : ''}${plan.body.query.filter?.['ap:language'] ? ` in ${plan.body.query.filter['ap:language'].join(', ')}` : ''}`,
      note: agents.length
        ? `${agents.length} agent(s) from the public registry, ordered by relevance — public facts, never a record of ours and never authority; engage one by its name or address.`
        : resolution && !resolution.resolvedTo
          ? `nothing matched: the registry could not read the capability — ${resolution.because}${resolution.candidates.length ? ` (candidates: ${resolution.candidates.join(', ')})` : ''}. Say it another way or drop the capability; the registry was not widened.`
          : 'nothing registered matched; the registry was asked, not guessed for.',
    };
  };
}

export const DISCOVERY_INSPECT_TOOL: ToolSpec = {
  id: DISCOVERY_INSPECT_CAPABILITY,
  answers: ['what does this agent offer', 'inspect', 'what skills does', 'who runs', 'is the card current'],
  verbs: ['inspect'],
  description:
    'INSPECTS ONE AGENT BEFORE ENGAGING IT: its public A2A card, re-fetched through its registry NAME\'s own records (the card '
    + 'URL and the digest the name pins on chain) — who it says it is, what skills it declares, its provider, and whether '
    + 'the card served now still matches what its records pin. Public facts, read only; it authorizes nothing and it '
    + 'never asks the agent anything. Args: agent (the registry name, e.g. ligonier.svc, as discovery returned it).',
  inputSchema: { type: 'object', properties: { agent: { type: 'string', description: 'The agent\'s registry name (ligonier.svc)' } }, required: ['agent'] },
  establishes: 'lookup',
};

/** The card through the NAME's records, pinned when the records pin it — 387's inspect, at her agent. */
export function discoveryInspectInvoker(deps: Pick<ExternalAgentDeps, 'nameRecords' | 'fetch' | 'limits' | 'cardTrustFor'>): ToolInvoker {
  return async (_toolId, args) => {
    const name = String(args.agent ?? '').trim().toLowerCase();
    if (!name || /^0x[0-9a-f]{40}$/.test(name)) return { refused: 'inspect by registry NAME (ligonier.svc) — the name\'s own records say where its card is and what pins it' };
    if (!deps.nameRecords) return { refused: 'no name records are readable here' };
    const where = await cardOfName(name, deps.nameRecords);
    if ('refused' in where) return { refused: where.refused };
    let resolved;
    try { resolved = await resolveAgentCard(where.cardUrl, deps.fetch ?? fetch, where.pinnedDigest, deps.limits ?? {}); }
    catch (e) { return { refused: `the card at ${where.cardUrl} could not be read: ${e instanceof Error ? e.message : String(e)}`, cardUrl: where.cardUrl }; }
    // RUN-16 — SHOWN, never relied on: is the card signed by the key the agent's on-chain record binds? Inspect reads public
    // facts and routes nothing, so an unverified card is still shown — but it is shown as NOT verified. (The verifier re-parses the
    // card it is given and digests it canonically — RFC 8785 — so the parsed card's JSON is what it checks.)
    const trust = deps.cardTrustFor?.(name, where.cardUrl);
    let signatureVerified: boolean | null = null;
    if (trust?.verifyCardSignature) {
      try { signatureVerified = (await trust.verifyCardSignature(resolved.card, JSON.stringify(resolved.card))) === true; } catch { signatureVerified = false; }
    }
    const card = resolved.card as { name?: string; description?: string; provider?: { organization?: string; url?: string }; skills?: Array<{ id?: string; name?: string; description?: string }>; protocolVersion?: string; version?: string };
    const matchesPin = where.pinnedDigest ? where.pinnedDigest.toLowerCase() === resolved.cardDigest.toLowerCase() : null;
    return {
      name, cardUrl: where.cardUrl, endpoint: resolved.endpoint, cardDigest: resolved.cardDigest,
      pinned: !!where.pinnedDigest, ...(matchesPin !== null ? { matchesPin } : {}),
      signatureVerified, // true = signed by the agent's on-chain key · false = NOT verified · null = this deployment cannot check

      card: { name: card.name, description: card.description, provider: card.provider, protocolVersion: card.protocolVersion, version: card.version, skills: (card.skills ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description })) },
      note: signatureVerified === false ? `The card is NOT verified: its signature does not match the key ${name}'s on-chain record binds (or it publishes no binding) — say so; do not engage on it as if it were the agent's own word.` : matchesPin === false ? 'THE SERVED CARD DIFFERS from the digest its records pin — say so; do not engage on it as if current.' : `Public facts from ${name}'s own card${where.pinnedDigest ? ', matching the digest its records pin' : ' (its records pin no digest)'} — never authority.`,
    };
  };
}
