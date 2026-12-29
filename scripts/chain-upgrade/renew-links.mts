// AFTER A CONTRACT MOVE: what an agent and the person who looks after it allow each other ("I may act for this
// organization"), signed again under the current contracts, for the demo people whose keys this estate's Home holds. Real
// people's are renewed by their Home at their next visit (`moveStewardedAgents`); this is the same function. Reads first;
// `--run` signs. Safe to repeat: one that is already current is left alone.
//   NEXT_PUBLIC_CHAIN_ID=… NEXT_PUBLIC_DEPLOYMENT=… KEY_FILES=a.json,b.json npx tsx scripts/chain-upgrade/renew-links.mts [--only alice,bob] [--run]
import { readFileSync } from 'node:fs';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hashDelegation } from '@agenticprimitives/delegation';
import { CHAIN_ID, CONTRACTS, MOVED_CONTRACTS } from '../../apps/home/src/lib/chain';
import { underCurrentContracts } from '../../apps/home/src/lib/renewed-permission';
import { renewLinkPermissions } from '../../apps/home/src/home/onboarding';
const HOME = (process.env.HOME_URL ?? 'https://www.faithnet.me').replace(/\/$/, ''), run = process.argv.includes('--run');
const i = process.argv.indexOf('--only'), only = i > 0 ? process.argv[i + 1]!.split(',') : null;
const keys = new Map(process.env.KEY_FILES!.split(',').flatMap((f) => Object.entries(JSON.parse(readFileSync(f, 'utf8')) as Record<string, { eoaPrivateKey: Hex }>).map(([h, p]) => [h, privateKeyToAccount(p.eoaPrivateKey)] as const)));
const handles = [...keys.keys()].filter((h) => !only || only.includes(h));
const chain = createPublicClient({ transport: http(process.env.RPC_URL ?? `${HOME}/a2a/rpc`) });
const verifies = async (w: any) => (await chain.readContract({ address: w.delegator, abi: [{ type: 'function', name: 'isValidSignature', stateMutability: 'view', inputs: [{ type: 'bytes32' }, { type: 'bytes' }], outputs: [{ type: 'bytes4' }] }], functionName: 'isValidSignature', args: [hashDelegation({ ...w, salt: BigInt(w.salt) }, CHAIN_ID, CONTRACTS.delegationManager), w.signature] }).catch(() => '')) === '0x1626ba7e';
const tally: Record<string, number> = {}; const count = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; }; const said: string[] = [];
const post = async (path: string, body: unknown, bearer?: string): Promise<any> => (await fetch(`${HOME}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) })).json();
if (!MOVED_CONTRACTS.size) throw new Error('this deployment record names no replaced contracts');
await Promise.all(handles.map(async (handle) => {
  const s = await post('/connect/demo-signin', { handle, client_id: 'demo-web' }).catch(() => ({})); if (!s.homeSession) { count('people not signed in here'); return; }
  const person = String(s.agent).toLowerCase() as Address, read = async () => ((await (await fetch(`${HOME}/connect/related-orgs?surface=any`, { headers: { authorization: `Bearer ${s.homeSession}` } })).json()) as any).orgs ?? [];
  // Whoever owns the account that gave the permission signs it: the person themselves, or, for a co-manager or a member,
  // the organization's own owner. Asked of the chain, never guessed.
  const sign = async (giver: Address) => {
    for (const h of new Set([handle, ...keys.keys()])) {
      const k = keys.get(h)!;
      if (await chain.readContract({ address: giver, abi: [{ type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] }], functionName: 'isCustodian', args: [k.address] }).catch(() => false)) { if (h !== handle) count('signed by the organization\'s owner'); return (digest: Hex) => k.signMessage({ message: { raw: digest } }); }
    }
    throw new Error('its owner is not one of the people here');
  };
  for (const o of await read()) {
    const row = { agent: o.orgAgent as Address, stewardshipDelegation: o.stewardshipDelegation, membershipDelegation: o.membershipDelegation };
    const stale = (['stewardshipDelegation', 'membershipDelegation'] as const).filter((k) => row[k]?.caveats && underCurrentContracts(row[k], MOVED_CONTRACTS));
    if (!stale.length) { count('nothing to renew'); continue; }
    count('to renew'); if (!run) continue;
    try { count(await renewLinkPermissions(row, person, s.homeSession, sign, HOME, process.env.RPC_URL) ? 'renewed' : 'ended or withdrawn: left'); } catch (e) { count('FAILED'); said.push(`${handle} ${o.orgName ?? o.orgAgent}: ${String((e as Error).message).slice(0, 150)}`); }
  }
  if (run) for (const o of await read()) for (const [k, n] of [['stewardshipDelegation', 'steward permission'], ['membershipDelegation', 'membership']] as const) if (o[k]?.caveats) { const good = await verifies(o[k]); count(good ? `${n} verifies on the chain` : `${n} does NOT verify`); if (!good) said.push(`${handle} ${o.orgName ?? o.orgAgent}: ${n} does not verify`); }
}));
console.log(tally); for (const x of said.slice(0, 20)) console.log(x); if (said.length) process.exitCode = 1;
