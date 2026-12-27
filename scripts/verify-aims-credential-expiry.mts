// LIVE GATE verify-aims-credential-expiry — AIMS M4 (a credential MUST carry an explicit expiry after which it is not
// accepted; spec 450 §8.1), at this estate's Home and at the runtime's grant door.
//
//   [HOME_URL=… A2A_URL=…] npx tsx scripts/verify-aims-credential-expiry.mts
//
// Proves, live:
//   1. every credential a sign-in hands out carries an explicit expiry inside its class's bound in the lifetime table
//      (apps/shared/src/credential-lifetimes.ts): the Home session (`exp`, class home-session), the relying app's
//      id_token (`exp`, relying-app-id-token) and the person's site grant to it (its timestamp caveat's validUntil on
//      the estate's own TimestampEnforcer, person-site-grant);
//   2. a credential past its expiry is not accepted: an interactions grant the person signs herself (persona-sign),
//      complete in every other respect — her signature, the scope set, the estate's interactions service agent as
//      delegate — whose window closed an hour ago is refused by the runtime's grant door BECAUSE it expired; the same
//      wire not yet valid is refused for its window too.
// Negative twins: the same expired wire with a signature over another digest is refused for the signature instead (so
// the expired one had passed every check before the window); the judge refuses a session without `exp`, one over its
// class's bound, and a grant with no timestamp caveat.
// Effects: none. Both windowed wires are refused before anything is stored (the door stores only a wire live now), so
// a pass writes nothing; the persona is the fixture's outsider, who holds no role the other gates use.
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, decodeTimestampTerms, hashDelegation, ROOT_AUTHORITY, type Caveat, type Delegation } from '@agenticprimitives/delegation';
import { interactionsGrantScopes } from '@agenticprimitives/fabric/interactions';
import { A2A, HOME, fixture } from './fixture.mts';
import { gateChain } from './lib/gate-chain.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { judgeLifetime } from '../apps/shared/src/credential-lifetimes.ts';

type Hex = `0x${string}`;
const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { d } = estateForRuntime(ROOT, A2A);
const { chainId, enforcers: E } = await gateChain(A2A);
const interactionsSa = String(d.agents?.interactions ?? '').toLowerCase();
if (!/^0x[0-9a-f]{40}$/.test(interactionsSa)) { console.error(`✗ ${d.id}'s declaration names no interactions service agent`); process.exit(1); }

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t) as Record<string, any>; } catch { return { _raw: t.slice(0, 200), _status: r.status } as Record<string, any>; } };
const claims = (jwt: string) => JSON.parse(Buffer.from(String(jwt).split('.')[1] ?? '', 'base64url').toString('utf8')) as { iat?: number; exp?: number };

/** The judge for a token: an explicit `exp`, after `iat`, inside its lifetime class. */
export function judgeTokenExpiry(c: { iat?: number; exp?: number }, cls: string): { ok: boolean; why?: string } {
  if (typeof c.exp !== 'number') return { ok: false, why: `${cls}: no exp` };
  if (typeof c.iat !== 'number' || c.exp <= c.iat) return { ok: false, why: `${cls}: exp is not after iat` };
  const v = judgeLifetime(cls, c.exp - c.iat);
  return v.ok ? { ok: true } : { ok: false, why: v.why };
}
/** The judge for a wire: a timestamp caveat on the estate's enforcer with a nonzero validUntil, inside its class. */
export function judgeWireExpiry(w: { caveats?: Array<{ enforcer: string; terms: string }> }, timestamp: string, cls: string, now: number): { ok: boolean; why?: string; until?: number } {
  const c = (w.caveats ?? []).find((x) => x.enforcer.toLowerCase() === timestamp.toLowerCase());
  if (!c) return { ok: false, why: `${cls}: no timestamp caveat` };
  const until = Number(decodeTimestampTerms(c.terms as Hex).validUntil);
  if (!until) return { ok: false, why: `${cls}: validUntil 0 (no expiry)` };
  const v = judgeLifetime(cls, until - now);
  return v.ok ? { ok: true, until } : { ok: false, why: v.why };
}

const fail: string[] = [];
const now = Math.floor(Date.now() / 1000);
const handle = fixture.people.outsider;
const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-jp' }) }));
if (typeof si.homeSession !== 'string') { console.error(`✗ demo-signin for ${handle} was refused`); process.exit(1); }
const session: string = si.homeSession;
const principal = String(si.agent ?? '').toLowerCase() as Hex;
console.log(`${d.id}: chain ${chainId} · ${handle} ${principal}`);

// 1. what a sign-in hands out carries an explicit expiry
const checks: Array<[string, { ok: boolean; why?: string }]> = [
  ['Home session (exp)', judgeTokenExpiry(claims(session), 'home-session')],
  ['id_token (exp)', judgeTokenExpiry(claims(si.id_token), 'relying-app-id-token')],
  ['site grant (validUntil)', judgeWireExpiry(si.delegation ?? {}, E.timestamp, 'person-site-grant', now)],
];
for (const [k, v] of checks) { console.log(`  ${v.ok ? '✓' : '✗'} ${k}${v.ok ? '' : `: ${v.why}`}`); if (!v.ok) fail.push(k); }

// 2. an expired credential is refused at the door that checks it
const sign = async (digest: Hex): Promise<Hex> => {
  const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ digest }) }));
  if (typeof b.signature !== 'string') throw new Error(`persona-sign refused: ${String(b.error ?? b._raw ?? '').slice(0, 160)}`);
  return b.signature as Hex;
};
async function wire(validAfter: number, validUntil: number) {
  const caveats: Caveat[] = [
    buildVaultRecordScopeCaveat(interactionsGrantScopes(fixture.vaultServerId)),
    buildCaveat(E.timestamp, encodeTimestampTerms(validAfter, validUntil)),
    buildCaveat(E.value, encodeValueTerms(0n)),
  ];
  const del: Delegation = { delegator: principal, delegate: interactionsSa as Hex, authority: ROOT_AUTHORITY, caveats, salt: BigInt(`0x${randomBytes(16).toString('hex')}`), signature: '0x' };
  const digest = hashDelegation(del, chainId, E.delegationManager);
  return { ...del, salt: del.salt.toString(), signature: await sign(digest) };
}
const store = async (w: unknown) => {
  const r = await fetch(`${A2A}/interactions/${principal}/grant`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ session, delegation: w }) });
  return { status: r.status, error: String((await j(r)).error ?? '') };
};
const expired = await wire(0, now - 3600);
const late = await store(expired);
console.log(`  expired grant (window closed 1 h ago) → ${late.status} ${late.error}`);
if (late.status < 400 || !/expired/i.test(late.error)) fail.push(`an expired grant was not refused for its expiry (${late.status} ${late.error})`);
const early = await store(await wire(now + 86400, now + 2 * 86400));
console.log(`  not-yet-valid grant (opens tomorrow) → ${early.status} ${early.error}`);
if (early.status < 400 || !/not valid yet/i.test(early.error)) fail.push(`a not-yet-valid grant was not refused for its window (${early.status} ${early.error})`);

// twins
const otherSig = { ...expired, signature: (await wire(0, now - 3600)).signature };
const forged = await store(otherSig);
console.log(`  twin: the expired grant signed over another digest → ${forged.status} ${forged.error}`);
if (forged.status < 400 || /expired/i.test(forged.error)) fail.push('the signature twin was not refused before its window was read — the expiry refusal proves nothing');
if (judgeTokenExpiry({ iat: now }, 'home-session').ok) fail.push('the judge accepted a session with no exp');
if (judgeTokenExpiry({ iat: now, exp: now + 30 * 86400 }, 'home-session').ok) fail.push('the judge accepted a 30-day Home session');
if (judgeWireExpiry({ caveats: (si.delegation?.caveats ?? []).filter((c: { enforcer: string }) => c.enforcer.toLowerCase() !== E.timestamp.toLowerCase()) }, E.timestamp, 'person-site-grant', now).ok) fail.push('the judge accepted a grant with no timestamp caveat');
console.log('  twins (judge): a session with no exp, a 30-day session and a grant with its timestamp caveat removed are refused');

if (fail.length) { for (const f of fail) console.error(`  ✗ ${f}`); console.error('✗ verify-aims-credential-expiry'); process.exit(1); }
console.log('✓ verify-aims-credential-expiry');
