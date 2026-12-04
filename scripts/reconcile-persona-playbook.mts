/**
 * A DEMO PERSONA'S PINNED PLAYBOOK MUST BE ONE THE DEPLOYMENT APPROVES — the second half of the gate pre-step.
 *
 * The runtime runs a stored `archetype.assignment` only when its digest is in the bundle's `agentic.lock.json#definitions`
 * (spec 445 RUN-14, `playbook-approval.ts`); any other digest is refused (`playbookRefused: not-approved`) and the agent
 * runs the BARE harness — 91 tools with none of the person-steward's (`person.friend.add`, `person.credentials.list`,
 * `library.file.read`, …): "plan_refused: … which this agent does not offer" (alice, 2026-12-03: pinned 0x2b69b9003c…,
 * the lock's person-steward is 0xc1284330…; bob and nathan were current). A browser Home open re-pins (ensure-playbook);
 * a gate that only signs in never does. This reads her assignment and, when its digest is not in the lock, runs the
 * documented `assign-person-archetype.mts` for her (her own vault, her own session; grants nothing, spec 354 §1).
 *
 *   HOME_URL=https://www.faithnet.me npx tsx scripts/reconcile-persona-playbook.mts --handle alice
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const HOME = (arg('home') ?? process.env.HOME_URL ?? '').replace(/\/$/, '');
const handle = arg('handle');
if (!HOME || !handle) { console.error('usage: reconcile-persona-playbook.mts --home <url> --handle <persona>'); process.exit(2); }
const lock = JSON.parse(readFileSync(new URL('../agentic.lock.json', import.meta.url), 'utf8')) as { definitions?: Record<string, { digest?: string }> };
const approved = new Set(Object.values(lock.definitions ?? {}).map((d) => String(d.digest ?? '').toLowerCase()));
const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return {} as Record<string, unknown>; } };

const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-jp' }) })) as { homeSession?: string; agent?: string };
if (!si.homeSession || !si.agent) { console.log(`${handle}: no session`); process.exit(1); }
const got = await j(await fetch(`${HOME}/connect/channels`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${si.homeSession}` }, body: JSON.stringify({ action: 'archetypeAssignmentGet', communityId: si.agent.toLowerCase() }) })) as { record?: { definitionDigest?: string; archetypeId?: string } | null };
const rec = got.record;
if (!rec?.definitionDigest) { console.log(`${handle}: no assignment record (the Home assigns one on first open) — left alone`); process.exit(0); }
if (approved.has(rec.definitionDigest.toLowerCase())) { console.log(`${handle}: pinned ${rec.definitionDigest.slice(0, 14)}… (approved by the lock)`); process.exit(0); }
const archetype = String(rec.archetypeId ?? '').replace(/^skill:archetypes\//, '') || 'person-steward';
const r = spawnSync('npx', ['tsx', 'scripts/assign-person-archetype.mts', handle], { env: { ...process.env, HOME_URL: HOME, ARCHETYPE: archetype }, encoding: 'utf8', timeout: 90_000 });
console.log(`${handle}: pinned ${rec.definitionDigest.slice(0, 14)}… is NOT in the lock → re-assigned ${archetype}: ${(r.stdout ?? '').split('\n').filter((l) => l.startsWith(handle)).join(' ').slice(0, 160)}`);
process.exit(r.status === 0 ? 0 : 1);
