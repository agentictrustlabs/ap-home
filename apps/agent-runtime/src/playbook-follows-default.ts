// THE DEFAULT PLAYBOOK FOLLOWS THE CORPUS, AT THE AGENT (owner, 2026-11-04: nobody should have to go back to their Home
// for their agent to learn something). An assignment is a digest-pinned SNAPSHOT in the agent's vault. The Home moves a
// default-playbook snapshot forward when the person next opens it (`ensure-playbook.ts`, the same rule: the person chose
// nothing, the estate did), but a person who only uses another app never opens it, and their agent refuses the new
// capability as one it does not offer. So the runtime reads the current compiled default in place of the snapshot.
//
// READ ONLY: the vault record is not touched, and no authority moves — a playbook narrows what is OFFERED, every act
// still waits on its mandate. A playbook the person chose themselves stands exactly as pinned. A registry that cannot be
// reached, or an answer that does not hash or validate, leaves the snapshot standing: never worse than before.
import { definitionDigest, validateAgentHarnessDefinition, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import { isPinnedDigest } from './playbook-approval';
import { waitUntil as defer } from 'cloudflare:workers';

const REGISTRY = 'https://skills-a2a-production.richardpedersen3.workers.dev';
const BASE = { context: 'agentic-trust', archetype: 'person-steward' };
const TTL_MS = 5 * 60_000;
const FAILED_TTL_MS = 60_000;
/** How long a reply waits for a registry that has never answered here, and how long the question itself may take. */
const WAIT_MS = 3_000;
const TIMEOUT_MS = 25_000;

type Compiled = { definition: AgentHarnessDefinitionV1; digest: string };
type Log = (line: string) => void;
interface Pack { context: string; archetype: string; organization?: string; organizationName?: string; roleName?: string }
interface Assignment { type?: string; definition?: AgentHarnessDefinitionV1; definitionDigest?: string; composedFrom?: { base?: { context?: string; archetype?: string; digest?: string }; packs?: Pack[] } }

const memo = new Map<string, { at: number; ttl: number; value: Compiled | null }>();

// THE LAST GOOD ANSWER, KEPT FOR THE COLO. The registry compiles this definition on each request (2.5 to 4.5 s, measured
// 2026-12-29), so an isolate's first ask waited out WAIT_MS and then ran the snapshot anyway. A definition that was
// checked here is kept a day; past TTL_MS it still answers, and the registry is asked again behind the reply. It decides
// nothing more than before: the caller still requires a pinned digest, and the loader still checks the definition's hash.
const KEPT_S = 24 * 60 * 60;
const keptUrl = (key: string) => `https://playbook-default.internal/${encodeURIComponent(key)}`;
const colo = (): Cache | null => (globalThis as { caches?: { default?: Cache } }).caches?.default ?? null;
type Kept = { at: number; value: Compiled };
const kept = async (key: string): Promise<Kept | null> => {
  try { return ((await (await colo()?.match(keptUrl(key)))?.json()) as Kept | undefined) ?? null; } catch { return null; }
};
const keep = async (key: string, entry: Kept): Promise<void> => {
  try { await colo()?.put(keptUrl(key), Response.json(entry, { headers: { 'cache-control': `max-age=${KEPT_S}` } })); } catch { /* the next ask asks the registry */ }
};
export const clearPlaybookMemo = (): void => memo.clear();

const trusted = (b: { definition?: AgentHarnessDefinitionV1; digest?: string }): Compiled | null =>
  b.definition && b.digest && definitionDigest(b.definition) === b.digest && validateAgentHarnessDefinition(b.definition).ok ? { definition: b.definition, digest: b.digest } : null;

async function remembered(key: string, compile: () => Promise<Compiled | null>, now: number): Promise<Compiled | null> {
  const hit = memo.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.value;
  const ask = async () => {
    const value = await compile().catch(() => null);
    if (value) await keep(key, { at: now, value });
    return value;
  };
  const last = await kept(key);
  if (last) {
    const fresh = now - last.at < TTL_MS;
    memo.set(key, { at: fresh ? last.at : now, ttl: fresh ? TTL_MS : FAILED_TTL_MS, value: last.value });
    if (!fresh) defer(ask().then((value) => { if (value) memo.set(key, { at: now, ttl: TTL_MS, value }); }));
    return last.value;
  }
  // The reply stops waiting; the question goes on behind it, so a slow answer is there for the next ask.
  const asked = ask().then((value) => { memo.set(key, { at: now, ttl: value ? TTL_MS : FAILED_TTL_MS, value }); return value; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<'late'>((done) => { timer = setTimeout(() => done('late'), WAIT_MS); });
  const value = await Promise.race([asked, waited]);
  clearTimeout(timer);
  if (value !== 'late') return value;
  if (!memo.has(key)) memo.set(key, { at: now, ttl: FAILED_TTL_MS, value: null });
  defer(asked);
  return null;
}

const currentBase = (f: typeof fetch, now: number) => remembered('base', async () => {
  const r = await f(`${REGISTRY}/context/contexts/${BASE.context}/archetypes/${BASE.archetype}/definition`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return r.ok ? trusted((await r.json()) as Compiled) : null;
}, now);

/** Mirrors the Home's `packHeading`: the composed instructions must read the same whichever side composed them. */
const heading = (p: Pack): string | undefined => {
  if (!p.roleName) return undefined;
  if (!p.organization) return `${p.roleName} (added by you)`;
  return `${p.roleName} at ${p.organizationName?.trim() || `${p.organization.slice(0, 6)}…${p.organization.slice(-4)}`}`;
};

/** A pack re-scoped to another kind of agent refuses the whole composition; it cannot be held on the new version. */
const refusedPack = (error: string): string | null => /^(\S+\/\S+) is for .+ agents and cannot be added to an? .+ playbook/.exec(error)?.[1] ?? null;

const composeOnCurrent = (packs: Pack[], baseDigest: string, f: typeof fetch, now: number) =>
  remembered(`${baseDigest}:${JSON.stringify(packs.map((p) => [p.context, p.archetype, heading(p)]))}`, async () => {
    let left = packs;
    for (let i = 0; i <= packs.length; i++) {
      const r = await f(`${REGISTRY}/context/compose`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS),
        body: JSON.stringify({ base: BASE, packs: left.map((p) => ({ context: p.context, archetype: p.archetype, ...(heading(p) ? { as: heading(p) } : {}) })) }),
      });
      const b = (await r.json().catch(() => ({}))) as Compiled & { error?: string };
      if (r.ok) return trusted(b);
      const ref = refusedPack(String(b.error ?? ''));
      if (!ref || !left.some((p) => `${p.context}/${p.archetype}` === ref)) return null;
      left = left.filter((p) => `${p.context}/${p.archetype}` !== ref);
    }
    return null;
  }, now);

/** The assignment this agent should run under: the stored one, or the same one on the current default. */
export async function withCurrentDefault(raw: unknown, agent: string, log: Log = () => {}, f: typeof fetch = (...a) => fetch(...a), now = Date.now()): Promise<unknown> {
  if (!raw || typeof raw !== 'object') return raw;
  const rec = raw as Assignment;
  if (rec.type !== 'ap.archetype-assignment.v1' || !rec.definition || !rec.definitionDigest) return raw;
  const base = await currentBase(f, now);
  if (!base) return raw;
  const from = rec.composedFrom;
  const packs = from?.packs ?? [];
  let next: Compiled | null;
  if (from) {
    if (from.base?.context !== BASE.context || from.base?.archetype !== BASE.archetype) return raw; // a base they chose
    if (from.base.digest === base.digest) return raw;
    next = packs.length ? await composeOnCurrent(packs, base.digest, f, now) : base;
  } else {
    if (rec.definition.archetypeId !== base.definition.archetypeId) return raw; // a playbook they chose
    next = base;
  }
  if (!next || next.digest === rec.definitionDigest) return raw;
  // REGISTRY AHEAD OF PINS (aims-w2 §4, H14): a current default this deployment has not pinned would be REFUSED by the
  // loader's `isApproved` — following it would turn a loading snapshot into a refused playbook. The snapshot stands
  // until ap-home pins the new digest (beside the old one) and deploys; only then may the registry publish it.
  if (!isPinnedDigest(next.digest)) {
    log(`[playbook] ${agent}: the current default ${next.digest.slice(0, 10)}… is not pinned by this deployment — the stored ${rec.definitionDigest.slice(0, 10)}… stands`);
    return raw;
  }
  log(`[playbook] ${agent}: runs the current default (${rec.definitionDigest.slice(0, 10)}… → ${next.digest.slice(0, 10)}…)`);
  return { ...rec, definition: next.definition, definitionDigest: next.digest, archetypeId: next.definition.archetypeId, archetypeVersion: next.definition.archetypeVersion };
}
