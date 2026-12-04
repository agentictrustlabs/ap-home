// LIVE GATE verify-aims-admission — AIMS M1 (one identifier per agent; admission by the exact chain-qualified account).
//
//   [HOME_URL=… A2A_URL=…] npx tsx scripts/verify-aims-admission.mts
//
// Proves: a demo persona's own Home session (development estate, /connect/demo-signin) names her as an exact CAIP-10
// id on THIS estate's chain, and the runtime admits it at her own account — her grants ledger answers.
// Negative twins (live): the SAME session addressed at another person's account is refused (an admitted credential is
// not admission to an agent it does not name); the same request with no session is refused; and the session's subject
// is checked to be chain-qualified for the estate's chain (a bare address or another chain's id fails the judge).
// Read-only: one grants-ledger read per case; nothing is written.
import { A2A, HOME, fixture } from './fixture.mts';
import { personaSession } from './lib/home-session.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { d } = estateForRuntime(ROOT, A2A);
/** The chain the runtime declares (public /health) — the one an exact id on this estate names. */
const chainId = Number(((await (await fetch(`${A2A}/health`)).json()) as { chainId?: number }).chainId ?? NaN);
if (!Number.isFinite(chainId)) { console.error(`✗ ${A2A}/health declares no chainId`); process.exit(1); }

/** The session's `sub`, read (not verified — the runtime verifies it; the gate only reads what it names). */
const subOf = (jwt: string): string => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')).sub as string;
/** The judge: an exact CAIP-10 account id on this estate's chain. */
export function judgeSubject(sub: unknown, expectChain: number): { ok: boolean; why?: string; address?: string } {
  const m = /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(String(sub ?? ''));
  if (!m) return { ok: false, why: `not a chain-qualified CAIP-10 account id: ${String(sub).slice(0, 60)}` };
  if (Number.isFinite(expectChain) && m[1] !== String(expectChain)) return { ok: false, why: `names chain ${m[1]}, the estate is ${expectChain}` };
  return { ok: true, address: m[2]!.toLowerCase() };
}
const ledger = (addr: string, session: string | null) => fetch(`${A2A}/interactions/${addr}/grants.list`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { authorization: `Bearer ${session}` } : {}) },
  body: JSON.stringify(session ? { session } : {}),
});

const fail: string[] = [];
const alice = await personaSession(HOME, fixture.people.steward);
const dave = await personaSession(HOME, fixture.people.outsider);
const a = judgeSubject(subOf(alice), chainId);
const o = judgeSubject(subOf(dave), chainId);
console.log(`${d.id}: runtime ${A2A} · chain ${chainId}`);
if (!a.ok || !o.ok) fail.push(`subject: ${a.why ?? o.why}`);
else {
  const own = await ledger(a.address!, alice);
  console.log(`  own account (${fixture.people.steward}) → ${own.status}`);
  if (own.status !== 200) fail.push(`her own account refused her own session (${own.status})`);
  const other = await ledger(o.address!, alice);
  console.log(`  twin: same session at ${fixture.people.outsider}'s account → ${other.status}`);
  if (other.status !== 403) fail.push(`expected other-account authorization refusal (${other.status})`);
  const none = await ledger(a.address!, null);
  console.log(`  twin: no session → ${none.status}`);
  if (none.status !== 401) fail.push(`expected authentication refusal (${none.status})`);
  // judge twins: the same subject unqualified, and on another chain
  if (judgeSubject(a.address, chainId).ok) fail.push('the judge accepted a bare address');
  if (judgeSubject(`eip155:${chainId + 1}:${a.address}`, chainId).ok) fail.push('the judge accepted another chain');
}
if (fail.length) { for (const f of fail) console.error(`  ✗ ${f}`); console.error('✗ verify-aims-admission'); process.exit(1); }
console.log('✓ verify-aims-admission');
