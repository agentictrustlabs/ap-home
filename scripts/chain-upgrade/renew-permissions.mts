// AFTER A CONTRACT MOVE: renew the three permissions every agent's Home gives (storage, inbox delivery, vault key), for the
// accounts whose owners' keys are held here. Real people's are renewed by their own Home at their next visit; this is the
// same three signatures for the demo people and the agents they look after. It changes no permission's scope, and a vault
// key is looked up by its owner, so records stay readable. Reads first; does only what is stale. Safe to repeat.
//   NEXT_PUBLIC_CHAIN_ID=… NEXT_PUBLIC_DEPLOYMENT=… NEXT_PUBLIC_INTERACTIONS_SERVICE_SA=… NEXT_PUBLIC_DELIVERY_SERVICE_SA=… \
//   KEY_FILES=a.json,b.json npx tsx scripts/chain-upgrade/renew-permissions.mts <accounts.json> [--only 0x…,0x…] [--parts storage,delivery,vault] [--run]
import { buildVaultKeyUseCaveat, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { keccak256, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { readFileSync } from 'node:fs';
import { CHAIN_ID, CONTRACTS } from '../../apps/home/src/lib/chain';
import { DELIVERY_SERVICE_SA, INTERACTIONS_SERVICE_SA, MCP_SERVER_ID } from '../../apps/home/src/lib/inbox-delivery';
import { issueInboxDeliveryDelegation, issueInteractionsDelegation, issueSessionDelegation, ORG_INTERACTIONS_SESSION_LEAF_LADDER_RUNGS, ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS, toWire } from '../../apps/home/src/lib/delegation';
const HOME = (process.env.HOME_URL ?? 'https://www.faithnet.me').replace(/\/$/, ''); const [,, accF, ...rest] = process.argv as string[]; const run = rest.includes('--run');
const opt = (n: string) => (rest.includes(n) ? rest[rest.indexOf(n) + 1]!.toLowerCase().split(',') : null); const only = opt('--only'), parts = new Set(opt('--parts') ?? ['storage', 'delivery', 'vault']);
type Persona = { handle: string; key: ReturnType<typeof privateKeyToAccount> }; const byOwner = new Map<string, Persona>();
for (const f of process.env.KEY_FILES!.split(',')) for (const [handle, p] of Object.entries(JSON.parse(readFileSync(f, 'utf8')) as Record<string, { eoaPrivateKey: Hex }>)) { const key = privateKeyToAccount(p.eoaPrivateKey); if (!byOwner.has(key.address.toLowerCase())) byOwner.set(key.address.toLowerCase(), { handle, key }); }
const j = async (r: Response): Promise<any> => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 160), _status: r.status }; } };
const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => { for (let i = 0; ; i++) { const r = await fetch(`${HOME}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, ...headers }, body: JSON.stringify(body) }); if ((r.status === 429 || r.status >= 502) && i < 5) { await new Promise((z) => setTimeout(z, 4000 * (i + 1))); continue; } return j(r); } };
const all = (JSON.parse(readFileSync(accF!, 'utf8')) as { a: Address; owners: Address[] }[]).filter((x) => (!only || only.includes(x.a.toLowerCase())) && x.owners.some((o) => byOwner.has(o.toLowerCase())));
const people = new Map<string, string>(); const sessions = new Map<string, Promise<string>>(); const session = (h: string) => { if (!sessions.has(h)) sessions.set(h, post('/connect/demo-signin', { handle: h, client_id: 'demo-jp' }).then((s) => { if (!s.homeSession) throw new Error(`${h} could not sign in: ${JSON.stringify(s).slice(0, 120)}`); people.set(h, String(s.agent).toLowerCase()); return s.homeSession as string; })); return sessions.get(h)!; };
const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } }); const csrf = { cookie: (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '', 'x-csrf-token': (await j(csrfRes)).token ?? '' };
const sk = await j(await fetch(`${HOME}/a2a/agent/interactions-session-key`)); const info = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/server-info`)); if (!sk.address || !info.serverKey) throw new Error('the runtime or the vault did not say which key signs for it');
const presentsTo = [INTERACTIONS_SERVICE_SA!, ...(DELIVERY_SERVICE_SA ? [DELIVERY_SERVICE_SA] : [])] as Address[]; const tally: Record<string, number> = {}; const said: string[] = []; const count = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };
async function one(x: { a: Address; owners: Address[] }) {
  const a = x.a.toLowerCase() as Address, who = byOwner.get(x.owners.find((o) => byOwner.has(o.toLowerCase()))!.toLowerCase())!; const sign = (h: Hex) => who.key.signMessage({ message: { raw: h } });
  const st = await j(await fetch(`${HOME}/a2a/interactions/${a}/status`)); const vk = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/is-bound?owner=${a}`));
  // Only what this agent already had: a permission nobody gave is not made here.
  const need = { storage: st.granted === true && st.current !== true, delivery: st.deliveryGranted !== true && !!st.deliveryStale, vault: vk.bound !== true && vk.stale === true };
  const ask = async (part: keyof typeof need, f: () => Promise<any>) => { if (!parts.has(part) || !need[part]) return; count(`${part} stale`); if (!run) return; const r = await f().catch((e) => ({ error: e instanceof Error ? e.message : String(e) })); if (r.ok === true) count(`${part} renewed`); else { count(`${part} FAILED`); said.push(`${a} (${who.handle}) ${part}: ${JSON.stringify(r).slice(0, 170)}`); } };
  await ask('storage', async () => { const s = await session(who.handle); const person = a === people.get(who.handle); /* the account the Home signs them in to */ const grant = toWire(await issueInteractionsDelegation(a, INTERACTIONS_SERVICE_SA!, MCP_SERVER_ID, sign));
    const leaves = await Promise.all(Array.from({ length: person ? 1 : ORG_INTERACTIONS_SESSION_LEAF_LADDER_RUNGS }, async (_, i) => toWire(await issueSessionDelegation(a, sk.address, sign, presentsTo, person ? undefined : (i + 1) * ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS))));
    return post(`/a2a/interactions/${a}/grant`, { delegation: grant, session: s, ...(person ? { sessionLeaf: leaves[0] } : { sessionLeaves: leaves }) }, csrf); });
  await ask('delivery', async () => post(`/a2a/interactions/${a}/grant.delivery.put`, { delegation: toWire(await issueInboxDeliveryDelegation(a, DELIVERY_SERVICE_SA!, MCP_SERVER_ID, sign)), session: await session(who.handle) }, csrf));
  await ask('vault', async () => { const issuedAt = Math.floor(Date.now() / 1000); const p = await post('/mcp-bind/custody/vault-key/provision', { owner: a, issuedAt, proof: await sign(keccak256(toBytes(['demo-mcp:vault-key-provision:v1', a, String(issuedAt)].join('\n')))) }); if (!p.ok) return p;
    if (p.alreadyExisted !== true) throw new Error('the key service made a NEW key for an owner that had one: stopped before binding it');
    const vaultId = info.serverId, resources = info.defaultResources, classificationCeiling = info.classificationCeiling, ops = info.ops; const d: Delegation = { delegator: a, delegate: info.serverKey, authority: ROOT_AUTHORITY, caveats: [buildVaultKeyUseCaveat({ vaultId, kmsKeyRef: p.kmsKeyRef, resources, classificationCeiling, ops, noSubdelegation: true })], salt: BigInt(`0x${crypto.randomUUID().replaceAll('-', '')}`), signature: '0x' };
    d.signature = await sign(hashDelegation(d, CHAIN_ID, CONTRACTS.delegationManager)); return post('/mcp-bind/custody/vault-key/bind', { owner: a, vaultId, kmsKeyRef: p.kmsKeyRef, allowedResources: resources, classificationCeiling, ops, expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(), authorization: { ...d, salt: d.salt.toString() } }); });
}
const q = [...all]; await Promise.all(Array.from({ length: 6 }, async () => { for (let x = q.shift(); x; x = q.shift()) await one(x).catch((e) => { count('UNREAD'); said.push(`${x!.a}: ${String(e).slice(0, 150)}`); }); }));
console.log(`agents ${all.length}`, tally); for (const s of said.slice(0, 25)) console.log(s); if (said.length) process.exitCode = 1;
