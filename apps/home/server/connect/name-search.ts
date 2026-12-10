// GET /connect/name-search?q=<letters> — people whose FaithNet name matches what was typed, for a "find a person" box.
//
//   → { ok, names: [{ name, agent }], complete }     at most eight; `complete: false` while the list is still being read
//
// A signed-in person only: a Home session, or the id_token of an app listed for `name-search`. Names are public on the
// chain; this only saves typing one exactly. The list and its upkeep are src/lib/name-search.ts.
import { createPublicClient, http, type Hex } from 'viem';
import { agentNameRegistryAbi } from '@agenticprimitives/agent-naming';
import type { Address } from '@agenticprimitives/types';
import { personFromBearer } from '../_lib/person-bearer';
import type { FnContext } from '../_lib/server-broker';
import { CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { refreshIndex, searchNames, searchText, type NameIndex, type NameReader } from '../../src/lib/name-search';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors } });

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

/** People's names. */
const ROOT = 'me';
const KEY = `name-index:${ROOT}`;
/** The list is brought up to date at most this often; between, a search reads what Home kept. */
const FRESH_MS = 60_000;

function chainReader(env: FnContext['env']): NameReader {
  const client = createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL, { batch: true }) });
  const registry = CONTRACTS.agentNameRegistry as Address;
  const read = <T,>(functionName: string, args: readonly unknown[]): Promise<T> =>
    client.readContract({ address: registry, abi: agentNameRegistryAbi, functionName, args } as never) as Promise<T>;
  let root: Promise<Hex> | null = null;
  const rootNode = () => (root ??= read<Hex>('rootByLabel', [ROOT]));
  return {
    count: async () => Number(await read<bigint>('childCount', [await rootNode()])),
    page: async (offset, limit) => {
      const [nodes, owners] = await read<[Hex[], string[]]>('getChildrenPage', [await rootNode(), BigInt(offset), BigInt(limit)]);
      const labels = await Promise.all(nodes.map((node) => read<string>('label', [node]).catch(() => '')));
      return nodes.map((_, i) => ({ label: String(labels[i] ?? '').toLowerCase(), agent: String(owners[i] ?? '').toLowerCase() }));
    },
  };
}

export interface Deps { reader?: NameReader; now?: () => number }

export async function handleGet({ request, env }: FnContext, deps: Deps = {}): Promise<Response> {
  const who = await personFromBearer(request, env, { apps: 'listed', route: 'name-search' });
  if (!who) return json({ ok: false, code: 'sign_in_required', error: 'Sign in with Home first.' }, 401);
  const text = searchText(new URL(request.url).searchParams.get('q'), ROOT);
  if (text.length < 2) return json({ ok: true, names: [], complete: true });
  const now = deps.now?.() ?? Date.now();
  const raw = await env.AUTH_CODES.get(KEY);
  let kept: (NameIndex & { at?: number }) | null = null;
  try { kept = raw ? (JSON.parse(raw) as NameIndex & { at?: number }) : null; } catch { kept = null; }
  let index: NameIndex | null = kept;
  if (!kept || kept.names.length < kept.count || now - (kept.at ?? 0) > FRESH_MS) {
    try {
      index = await refreshIndex(kept, ROOT, deps.reader ?? chainReader(env));
      await env.AUTH_CODES.put(KEY, JSON.stringify({ ...index, at: now }));
    } catch {
      // The chain did not answer: search what Home kept, and say nothing is known when it kept nothing.
      if (!kept) return json({ ok: false, code: 'names_unavailable', error: 'The naming service did not answer. Try again shortly.' }, 503);
    }
  }
  const found = searchNames(index!, text).map((n) => ({ name: `${n.label}.${ROOT}`, agent: n.agent }));
  return json({ ok: true, names: found, complete: index!.names.length >= index!.count });
}

export const onRequestGet = (c: FnContext) => handleGet(c);
