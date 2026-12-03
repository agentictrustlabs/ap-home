/**
 * CAPTURE A REAL ESTATE'S PRINCIPAL FACTS — READ-ONLY (aims-w2 review B2).
 *
 *   npx tsx scripts/capture-principal-facts.mts --estate faithnet [--rpc <url>] treasury=<name|0x…> org=<name|0x…> person=<name|0x…>
 *
 * Runs the runtime's REAL reader (`principalFactsFor` → harness `chainPrincipalFacts`) against the estate's chain, with
 * every read it makes recorded — view calls (`eth_call`) and `eth_getCode` only; nothing is signed or sent. The RPC is the
 * estate runtime's PUBLIC read proxy (`https://a2a.<first A2A_PUBLIC_BASE_DOMAIN>/rpc`, the one its Home's browser uses),
 * so no credential is read or printed. Contract addresses are the runtime's declared vars for that estate
 * (apps/agent-runtime/wrangler.toml `[env.<id>.vars]`). Writes test/fixtures/<estate>-principal-facts.json; the test
 * (test/principal-facts-real-b2.test.ts) replays it through the same reader and the approval judgment.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { AgentNamingClient } from '@agenticprimitives/agent-naming';
import { principalFactsFor } from '../src/principal-facts.js';

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const ESTATE = arg('estate') ?? 'faithnet';
const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
const section = (() => {
  const start = toml.indexOf(`[env.${ESTATE}.vars]`);
  if (start < 0) throw new Error(`no [env.${ESTATE}.vars] in wrangler.toml`);
  const next = toml.slice(start + 1).search(/^\[env\.(?!\S*\.vars\])/m);
  return next < 0 ? toml.slice(start) : toml.slice(start, start + 1 + next);
})();
const v = (k: string) => new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm').exec(section)?.[1];
const CHAIN_ID = Number(v('CHAIN_ID'));
const RPC = arg('rpc') ?? `https://a2a.${(v('A2A_PUBLIC_BASE_DOMAIN') ?? '').split(',')[0]}/rpc`;
const contracts = { AGENT_RELATIONSHIP: v('AGENT_RELATIONSHIP'), CUSTODY_POLICY: v('CUSTODY_POLICY'), AGENT_NAME_REGISTRY: v('AGENT_NAME_REGISTRY'), AGENT_NAME_UNIVERSAL_RESOLVER: v('AGENT_NAME_UNIVERSAL_RESOLVER'), PROFILE_RESOLVER: v('PROFILE_RESOLVER') };
for (const [k, a] of Object.entries(contracts)) if (!a || !/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`${ESTATE} declares no ${k}`);

const pub = createPublicClient({ transport: http(RPC, { batch: false }) });
const chainId = await pub.getChainId();
if (chainId !== CHAIN_ID) throw new Error(`the RPC answers chain ${chainId}, ${ESTATE} declares ${CHAIN_ID}`);
const naming = new AgentNamingClient({ rpcUrl: RPC, chainId, registry: contracts.AGENT_NAME_REGISTRY as Address, universalResolver: contracts.AGENT_NAME_UNIVERSAL_RESOLVER as Address, profileResolver: contracts.PROFILE_RESOLVER as Address });

const json = (x: unknown) => JSON.stringify(x, (_k, val) => (typeof val === 'bigint' ? { $bigint: val.toString() } : val));
const reads: Record<string, unknown> = {};
const key = (kind: string, address: string, fn = '', args: readonly unknown[] = []) => `${kind}|${address}|${fn}|${json(args)}`.toLowerCase(); // case-blind: an address is one account
const recorded = <T>(k: string, p: Promise<T>) => p.then((val) => { reads[k] = { ok: true, value: JSON.parse(json(val ?? null)) }; return val; }, (e: unknown) => { reads[k] = { ok: false, error: e instanceof Error ? e.message.split('\n')[0] : String(e) }; throw e; });

const port = principalFactsFor({
  readContract: (a) => recorded(key('call', a.address, a.functionName, a.args ?? []), pub.readContract(a as never) as Promise<unknown>),
  getCode: (a) => recorded(key('code', a.address), pub.getCode(a)),
  derivedTypeOf: (agent) => recorded(key('agentType', agent), naming.readDerivedType(agent).then((r) => r.agentType ?? null)),
  primaryNameOf: (agent) => recorded(key('primaryName', agent), naming.reverseResolve(agent)),
  relationships: contracts.AGENT_RELATIONSHIP,
  custodyPolicy: contracts.CUSTODY_POLICY,
})!;

const accounts: Array<{ kind: string; label: string; address: Address; facts?: unknown; error?: string }> = [];
for (const spec of process.argv.slice(2).filter((a) => /^[a-z]+=/.test(a))) {
  const [kind, label] = spec.split('=') as [string, string];
  const address = (/^0x[0-9a-fA-F]{40}$/.test(label) ? label : await naming.resolveName(label)) as Address | null;
  if (!address) throw new Error(`${label} resolves to no agent on ${ESTATE}`);
  const entry: (typeof accounts)[number] = { kind, label, address: address.toLowerCase() as Address };
  try { entry.facts = JSON.parse(json(await port.factsOf(address))); } catch (e) { entry.error = (e as Error).message; }
  accounts.push(entry);
  console.log(`${kind.padEnd(9)} ${label.padEnd(24)} ${entry.address} ${entry.error ? `UNREADABLE: ${entry.error}` : 'read'}`);
}
const block = await pub.getBlockNumber();
const out = new URL(`../test/fixtures/${ESTATE}-principal-facts.json`, import.meta.url);
writeFileSync(out, `${JSON.stringify({
  _: `Captured read-only from ${ESTATE} (eip155:${chainId}) at block ${block} by scripts/capture-principal-facts.mts. Every response the real reader asked for, keyed kind|address|function|args. Do not edit: re-capture.`,
  estate: ESTATE, chainId, block: block.toString(), capturedAt: new Date().toISOString(), contracts, accounts, reads,
}, null, 2)}\n`);
console.log(`wrote ${out.pathname} (${Object.keys(reads).length} reads)`);
