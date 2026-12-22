// Town spec 459. The release pin @agenticprimitives/context 0.0.0-alpha.32
// predates /kinds. Keep the fixed public read until a pin exposes it.
import { ASK_DISCOVERY_TOOLS as published, askDiscoveryInvoker as publishedInvoker, type DiscoveryFetch } from '@agenticprimitives/context';
import type { ToolInvoker, ToolSpec } from '@agenticprimitives/orchestration';

const id = 'list_agents_by_kind';
const available = published.some(t => t.id === id);
const listing: ToolSpec = {
  id,
  description: 'List public agents by declared kind, agent type or name suffix. For example, use kind org to list organizations. For exact totals use list_agent_facets.',
  inputSchema: { type: 'object', properties: {
    kind: { type: 'string', enum: ['person', 'org', 'service'] },
    agentType: { type: 'string', description: 'Declared type from list_agent_facets.' },
    suffix: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
  } },
};

export const ASK_DISCOVERY_TOOLS = available ? published : [
  ...published.map(t => t.id === 'find_agents' ? { ...t, description: t.description.replace('kb.question', id) } : t),
  listing,
];
export const ASK_DISCOVERY_TOOL_IDS = new Set(ASK_DISCOVERY_TOOLS.map(t => t.id));

async function listByKind(read: DiscoveryFetch, args: Record<string, unknown>) {
  const query = new URLSearchParams();
  const listedBy: Record<string, string> = {};
  for (const key of ['kind', 'agentType', 'suffix']) {
    const value = args[key];
    if (value === undefined) continue;
    const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const slug = key === 'suffix' ? raw.replace(/^\./, '') : raw;
    if (key === 'kind' ? !['person', 'org', 'service'].includes(slug) : !/^[a-z0-9-]{1,32}$/.test(slug))
      throw new Error('Invalid public directory filter');
    query.set(key === 'suffix' ? 'tld' : key, slug);
    listedBy[key] = slug;
  }
  if (!query.size) throw new Error('Choose a kind, type or suffix for this listing');
  const limit = args.limit ?? 100;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid directory page size');
  query.set('limit', String(limit));
  const response = await read('/kinds?' + query.toString());
  const page = response?.ok ? await response.json().catch(() => null) as { ok?: boolean; results?: unknown[]; truncated?: boolean } | null : null;
  if (page?.ok !== true || !Array.isArray(page.results) || typeof page.truncated !== 'boolean' ||
      page.results.length > limit || page.results.some(x => !x || typeof x !== 'object' || Array.isArray(x)) ||
      (!page.results.length && page.truncated)) throw new Error('The directory listing could not be verified');
  const agents = page.results as Array<{ name?: string; displayName?: string }>;
  return {
    agents, count: agents.length, listedBy, complete: !page.truncated,
    citations: agents.map(row => row.name ?? row.displayName).filter(Boolean).slice(0, 10),
    ...(!agents.length ? { reason: 'No public agent declares the requested kind, type or suffix.' } : {}),
    ...(page.truncated ? { note: 'This page is incomplete. Use list_agent_facets for totals.' } : {}),
  };
}

export function askDiscoveryInvoker(deps: Parameters<typeof publishedInvoker>[0]): ToolInvoker {
  const invoke = publishedInvoker(deps);
  if (available) return invoke;
  return async (tool, args, ctx) => {
    if (tool === id) return listByKind(deps.fetchDiscovery, args);
    const result = await invoke(tool, args, ctx);
    if (tool === 'find_agents' && result && typeof result === 'object' && 'note' in result && typeof result.note === 'string')
      return { ...result, note: result.note.replace('kb.question', id) };
    return result;
  };
}
