// LIVE GATE verify-aims-wimse-identifier — AIMS M2 (exactly one WIMSE identifier per agent), as this estate meets it:
// met-by-equivalent E2 (spec 450 §2, §5.1). The identifier is a PROJECTION, derived, never recorded and not presented
// by any door of this estate (no door carries a `wimse://` value today — the gate checks that and says so).
//
//   [HOME_URL=… A2A_URL=…] npx tsx scripts/verify-aims-wimse-identifier.mts
//
// Proves, live: a demo persona's Home session names her as a CAIP-10 id on the estate's chain; the pinned
// `@agenticprimitives/admission` derivation (`workloadIdentifierFor`) gives ONE `wimse://<trust domain>/agent/eip155/
// <chainId>/<address>` for it, under the estate's trust domain (the Home host its declaration names — the estate that is
// her Home); a second sign-in derives the same value (exactly one); the parser reads it back to the same id; and the
// runtime admits THAT id at her own account (the identifier names the admitted agent, nothing else).
// Negative twins: another person's projection differs and the runtime refuses her session at the account it names; the
// parser refuses an EIP-55 (mixed-case) spelling, a port, userinfo, another scheme and a dot segment; the projection
// under another chain or another trust domain is not hers. Read-only: two grants-ledger reads; nothing is written.
import { resolve } from 'node:path';
import { A2A, HOME, fixture } from './fixture.mts';
import { personaSession } from './lib/home-session.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
// The pinned package, resolved where the workspace installs it (the edge is the app that depends on admission).
import { workloadIdentifierFor, parseWimseAgentIdentifier } from '../apps/edge/node_modules/@agenticprimitives/admission/dist/index.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { d } = estateForRuntime(ROOT, A2A);
const health = (await (await fetch(`${A2A}/health`)).json()) as Record<string, unknown>;
const chainId = Number(health.chainId ?? NaN);
if (!Number.isFinite(chainId)) { console.error(`✗ ${A2A}/health declares no chainId`); process.exit(1); }
/** The trust domain: the host of the estate's Home, as its declaration names it (an A-label FQDN, lower case). */
const trustDomain = String(d.homeHost ?? new URL(HOME).host).toLowerCase();

const subOf = (jwt: string): string => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')).sub as string;
const ledger = (addr: string, session: string) => fetch(`${A2A}/interactions/${addr}/grants.list`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ session }),
});

/** The judge: `w` is a WIMSE agent identifier under `td` that reads back to exactly `agentId` on `chain`. */
export function judgeWimse(w: unknown, agentId: string, td: string, chain: number): { ok: boolean; why?: string } {
  const p = parseWimseAgentIdentifier(w);
  if (!p) return { ok: false, why: `not a WIMSE agent identifier: ${String(w).slice(0, 90)}` };
  if (p.trustDomain !== td) return { ok: false, why: `trust domain ${p.trustDomain}, the estate's is ${td}` };
  if (Number(p.chainId) !== chain) return { ok: false, why: `chain ${p.chainId}, the estate is ${chain}` };
  if (p.agentId !== agentId.toLowerCase()) return { ok: false, why: `reads back to ${p.agentId}, not ${agentId}` };
  return { ok: true };
}

const fail: string[] = [];
const who = fixture.people.steward;
const s1 = await personaSession(HOME, who);
const s2 = await personaSession(HOME, who);
const o = await personaSession(HOME, fixture.people.outsider);
const [sub1, sub2, subO] = [subOf(s1), subOf(s2), subOf(o)];
console.log(`${d.id}: chain ${chainId} · trust domain ${trustDomain}`);
const m = /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(sub1);
if (!m || Number(m[1]) !== chainId) { console.error(`✗ the session's subject is not a CAIP-10 id on chain ${chainId}`); process.exit(1); }
const agentId = `eip155:${chainId}:${m[2]!.toLowerCase()}`;

// Not presented (E2): no door of this estate carries a wimse:// value — say so; if one ever does, it must be this one.
const presented = [JSON.stringify(health), Buffer.from(s1.split('.')[1]!, 'base64url').toString('utf8')].join(' ').match(/wimse:\/\/[^"'\s]+/g) ?? [];
const w1 = workloadIdentifierFor(sub1, trustDomain).value;
const w2 = workloadIdentifierFor(sub2, trustDomain).value;
const wO = workloadIdentifierFor(subO, trustDomain).value;
console.log(`  ${who}: ${w1}`);
console.log(`  presented by a door: ${presented.length ? presented.join(', ') : 'none (met-by-equivalent E2: derived, not presented)'}`);
for (const p of presented) if (p !== w1 && p !== wO) fail.push(`a door presents ${p}, which is not the derivation`);

const j = judgeWimse(w1, agentId, trustDomain, chainId);
if (!j.ok) fail.push(`derivation: ${j.why}`);
if (w1 !== w2) fail.push('two sign-ins of one person derive two identifiers');
const back = parseWimseAgentIdentifier(w1);
const own = await ledger(back?.address ?? '0x', s1);
console.log(`  the runtime at the account the identifier names (${back?.address}) → ${own.status}`);
if (own.status !== 200) fail.push(`the runtime did not admit her at the account her identifier names (${own.status})`);

// twins
if (wO === w1) fail.push('two people share one identifier');
const other = await ledger(parseWimseAgentIdentifier(wO)?.address ?? '0x', s1);
console.log(`  twin: her session at the account ${fixture.people.outsider}'s identifier names → ${other.status}`);
if (other.status < 400) fail.push(`another person's identifier admitted her session (${other.status})`);
const addr = m[2]!.toLowerCase();
const mixed = `0x${addr.slice(2).replace(/[a-f]/, (c) => c.toUpperCase())}`;
const malformed: Record<string, string> = {
  'mixed-case address': w1.replace(addr, mixed),
  port: w1.replace(trustDomain, `${trustDomain}:443`),
  userinfo: w1.replace(trustDomain, `x@${trustDomain}`),
  'spiffe scheme': w1.replace('wimse://', 'spiffe://'),
  'dot segment': w1.replace('/agent/', '/agent/./'),
};
for (const [k, v] of Object.entries(malformed)) if (parseWimseAgentIdentifier(v)) fail.push(`the parser accepted a ${k}`);
if (judgeWimse(workloadIdentifierFor(`eip155:${chainId + 1}:${addr}`, trustDomain).value, agentId, trustDomain, chainId).ok) fail.push('the judge accepted another chain');
if (judgeWimse(workloadIdentifierFor(agentId, `other.${trustDomain}`).value, agentId, trustDomain, chainId).ok) fail.push('the judge accepted another trust domain');
if (judgeWimse(wO, agentId, trustDomain, chainId).ok) fail.push("the judge accepted another person's identifier");
console.log(`  twins: ${Object.keys(malformed).join(', ')} refused by the parser; another chain, trust domain and person refused by the judge`);

if (fail.length) { for (const f of fail) console.error(`  ✗ ${f}`); console.error('✗ verify-aims-wimse-identifier'); process.exit(1); }
console.log('✓ verify-aims-wimse-identifier');
