/**
 * THE CARD ROOM'S CAST, UNDER NEW CONTRACTS. A permission names the contracts that enforce it, so a chain's move to a new
 * contracts generation ends every one that was signed before it. This signs each again, by the same custodian, with the
 * same terms: who may be written to, for how long, and which key may do it. Only the contract addresses differ.
 *
 *   npx tsx scripts/resign-cast-permissions.mts --in <the card room's stored note> --out <file> [--only <agent>] [--clubs <dir>]
 *
 * `--clubs` also signs again the clubs' own permissions (`wire_<address>.val`) whose steward is a demo person here.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { enableMessaging, recordStandingGrant, standingEnforcers } from '@agenticprimitives/runtime-member/equip';
import { CHAIN_POLL_MS } from './lib/chain-poll.mts';

const HOME = process.env.HOME_URL ?? 'https://www.faithnet.me', A2A = process.env.A2A_URL ?? 'https://a2a.faithnet.io';
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const PEOPLE = ['alice', 'bob', 'carol', 'dave', 'elena', 'nathan', 'david'];
const lc = (s: unknown) => String(s).toLowerCase();
const post = async (url: string, body: unknown, bearer?: string) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) })).json() as Promise<Record<string, any>>;
const get = async (url: string, bearer?: string) => (await fetch(url, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} })).json() as Promise<Record<string, any>>;

const dep = await get(`${A2A}/deployments`);
const digestBinding = process.env.DIGEST_BINDING_ENFORCER ?? dep.digestBindingEnforcer;
if (!dep.delegationManager || !digestBinding) throw new Error('the runtime names no permission contract, or DIGEST_BINDING_ENFORCER is needed');
const none = '0x0000000000000000000000000000000000000000' as Address;
const contracts = { chainId: Number(dep.chainId), delegationManager: dep.delegationManager, timestampEnforcer: dep.timestampEnforcer, allowedMethodsEnforcer: dep.allowedMethodsEnforcer, valueEnforcer: dep.valueEnforcer, allowedTargetsEnforcer: dep.allowedTargetsEnforcer, agentRelationship: none, agentNameRegistry: none, permissionlessSubregistry: none, digestBindingEnforcer: digestBinding } as any;
const enforcers = standingEnforcers(contracts) as unknown as Record<string, Address>;

const people = new Map(await Promise.all(PEOPLE.map(async (handle) => {
  const si = await post(`${HOME}/connect/demo-signin`, { handle, client_id: 'demo-web' });
  if (!si.homeSession) throw new Error(`${handle} was not signed in: ${JSON.stringify(si).slice(0, 160)}`);
  const orgs = (await get(`${HOME}/connect/related-orgs?surface=any`, si.homeSession)).orgs as Array<Record<string, any>> | undefined;
  const sign = async (digest: Hex): Promise<Hex> => { const b = await post(`${HOME}/connect/persona-sign`, { digest }, si.homeSession); if (!b.signature) throw new Error(`${handle} did not sign: ${JSON.stringify(b).slice(0, 160)}`); return b.signature; };
  return [handle, { bearer: si.homeSession as string, agent: lc(si.agent) as Address, orgs: orgs ?? [], sign }] as const;
})));
const stewardOf = (agent: string) => { for (const p of people.values()) { const row = p.orgs.find((o) => lc(o.orgAgent) === agent && o.stewardshipDelegation); if (row) return { ...p, stewardship: row.stewardshipDelegation }; } return null; };

/** The old enforcer's job, found by the address the note recorded for it. Anything unknown stops: no term is dropped. */
const again = async (wire: any, was: Record<string, string>, sign: (d: Hex) => Promise<Hex>) => {
  const caveats = wire.caveats.map((c: any) => { const job = Object.keys(was).find((k) => lc(was[k]) === lc(c.enforcer)); if (!job || !enforcers[job]) throw new Error(`no such enforcer here: ${c.enforcer}`); return { ...c, enforcer: enforcers[job] }; });
  const d = { ...wire, caveats, salt: BigInt(wire.salt), signature: '0x' } as Delegation;
  const hash = hashDelegation(d, contracts.chainId, contracts.delegationManager);
  return { hash, wire: { ...wire, caveats, signature: await sign(hash) } };
};
const chain = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(process.env.RPC_URL ?? `${A2A}/rpc`) });
const accepted = async (wire: any, hash: Hex) => (await chain.readContract({ address: wire.delegator, abi: [{ type: 'function', name: 'isValidSignature', stateMutability: 'view', inputs: [{ type: 'bytes32' }, { type: 'bytes' }], outputs: [{ type: 'bytes4' }] }], functionName: 'isValidSignature', args: [hash, wire.signature] })) === '0x1626ba7e';

const input = JSON.parse(readFileSync(arg('in')!, 'utf8')), out = arg('out')!, only = arg('only');
const done = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : { ...input, parts: {} };
const cast = new Set(Object.values<any>(input.parts).map((p) => lc(p.sa))), persons = new Set([...people.values()].map((p) => p.agent as string));
let failed = 0;
const work = Object.entries<any>(input.parts).filter(([n]) => (!only || n === only) && !done.parts[n]);
// One custodian's agents one after another; different custodians at once.
const byPerson = new Map<string, typeof work>();
for (const w of work) { const s = stewardOf(lc(w[1].sa)); const k = s?.agent ?? 'none'; byPerson.set(k, [...(byPerson.get(k) ?? []), w]); }
await Promise.all([...byPerson.values()].map(async (rows) => { for (const [name, p] of rows) {
  try {
    const me = lc(p.sa) as Address, s = stewardOf(me); if (!s) throw new Error('no demo person here is its steward');
    const custodian = { bearer: s.bearer, agent: s.agent, signDigest: s.sign }, was = p.standing.enforcers;
    const left = Number(BigInt(`0x${p.standing.wire.caveats[0].terms.slice(-64)}`)) - Math.floor(Date.now() / 1000); if (left <= 0) throw new Error('it had ended');
    const ask = await again(p.wire, was, s.sign), standing = await again(p.standing.wire, was, s.sign);
    if (!(await accepted(ask.wire, ask.hash)) || !(await accepted(standing.wire, standing.hash))) throw new Error('the agent does not accept the signature');
    const grant = { ...p.standing, ref: standing.hash, wire: standing.wire, enforcers, chainId: contracts.chainId, delegationManager: contracts.delegationManager, grantedAt: new Date().toISOString() };
    const recipients = p.standing.requirement.locations.filter((a: string) => cast.has(lc(a)) || persons.has(lc(a)));
    await enableMessaging({ a2a: A2A, member: me, recipients, contracts, custodian, stewardship: s.stewardship, validForSeconds: left } as any);
    await recordStandingGrant({ a2a: A2A, member: me, custodian, stewardship: s.stewardship, standing: grant, holderName: 'gamenight.faithnet.io' } as any);
    done.parts[name] = { ...p, wire: ask.wire, standing: grant }; writeFileSync(out, JSON.stringify(done), { mode: 0o600 });
    console.log(`ok      ${name} · ${recipients.length} recipients · ${Math.round(left / 86400)} days`);
  } catch (e) { failed++; console.log(`FAILED  ${name}: ${String((e as Error).message).slice(0, 220)}`); }
} }));

if (arg('clubs')) for (const f of readdirSync(arg('clubs')!).filter((x) => x.startsWith('wire_') && x.endsWith('.val'))) {
  const wire = JSON.parse(readFileSync(`${arg('clubs')}/${f}`, 'utf8')), was = Object.values<any>(input.parts)[0].standing.enforcers, s = stewardOf(lc(wire.delegator));
  if (!wire.caveats.every((c: any) => Object.values(was).some((a) => lc(a) === lc(c.enforcer)))) { console.log(`left    club ${wire.delegator.slice(0, 10)}: it had ended before this move`); continue; }
  if (!s) { failed++; console.log(`FAILED  club ${wire.delegator.slice(0, 10)}: no demo person here is its steward`); continue; }
  const r = await again(wire, was, s.sign); if (!(await accepted(r.wire, r.hash))) { failed++; console.log(`FAILED  club ${wire.delegator.slice(0, 10)}: not accepted`); continue; }
  writeFileSync(`${arg('clubs')}/${f}.new`, JSON.stringify(r.wire), { mode: 0o600 }); console.log(`ok      club ${wire.delegator.slice(0, 10)}`);
}
console.log(`${Object.keys(done.parts).length} of ${Object.keys(input.parts).length} signed, ${failed} failed`); process.exit(failed ? 1 : 0);
