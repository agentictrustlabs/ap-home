// AN ESTATE'S NAME ON AP COMMONS — `<id>.estate`, when its town's names are rooted there (spec 459 I1: ONE root; every
// public typed name, `.estate` included, is a record in AP Commons' AgentNameRegistry; 440 C2: no town re-registers a
// name). AP Commons' `.estate` root is open to anyone (a PermissionlessSubregistry: commit, wait, reveal) through its
// public gateway, on a free-gas chain, so the build claims it for the estate's own agent with a throwaway key: the
// name is the estate agent's from the first block, and the key that sent it owns nothing.
//
// The DNS rule (the owner's, 2026-12-21; 459 §4.5 I8): a name need not exist in DNS, but `<id>.estate` must not be a
// registered internet domain unless its holder's `_ens.<name> TXT "a=<owner>"` names the estate agent. When DNS
// cannot be asked, the build stops rather than guess.
import { randomBytes } from 'node:crypto';
import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CHAIN_POLL_MS } from '../lib/chain-poll.mts';

/** The `exact` DNS rule, as the Home's naming ticket applies it (apps/home/server/connect/naming-ticket.ts): is `name`
 *  a registered internet domain (A, AAAA, MX or NS), and if so does `_ens.<name>` TXT carry `a=<owner>`? */
export async function exactDomainCheck(name: string, owner: string, fetchFn: typeof fetch = fetch): Promise<{ registered: boolean; proven: boolean; unknown: boolean }> {
  const ask = async (host: string, type: string) => {
    const r = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error('dns');
    return (await r.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] };
  };
  try {
    let exists = false;
    for (const type of ['A', 'AAAA', 'MX', 'NS']) { const b = await ask(name, type); if (b.Status === 0 && (b.Answer ?? []).length) { exists = true; break; } }
    if (!exists) return { registered: false, proven: false, unknown: false };
    const want = 'a=' + owner.toLowerCase();
    const proven = ((await ask('_ens.' + name, 'TXT')).Answer ?? []).some((a) => a.type === 16 && String(a.data ?? '').replace(/"/g, '').split(/\s+/).some((kv) => kv.toLowerCase() === want));
    return { registered: true, proven, unknown: false };
  } catch { return { registered: false, proven: false, unknown: true }; }
}

export const FEDERATION_WELL_KNOWN = 'https://federation.agenticprimitives.foundation/.well-known/ap-federation.json';

export interface CommonsRoot { chainId: number; gateway: string; registry: Address; universalResolver?: Address; estate: { node: Hex; subregistry: Address } }

/** The federation's naming root, as it publishes it. Pure but for the fetch. */
export async function commonsRoot(fetchFn: typeof fetch = fetch): Promise<CommonsRoot> {
  const j = await (await fetchFn(FEDERATION_WELL_KNOWN, { signal: AbortSignal.timeout(15_000) })).json() as { naming?: { chainId?: number; gateway?: string; registry?: string; universalResolver?: string; roots?: { estate?: { node?: string; subregistry?: string } } } };
  const n = j.naming;
  if (!n?.gateway || !n.registry || !n.chainId || !n.roots?.estate?.node || !n.roots.estate.subregistry) throw new Error('the federation does not publish its .estate root (naming.roots.estate in ap-federation.json)');
  return { chainId: n.chainId, gateway: n.gateway, registry: n.registry as Address, ...(n.universalResolver ? { universalResolver: n.universalResolver as Address } : {}), estate: { node: n.roots.estate.node as Hex, subregistry: n.roots.estate.subregistry as Address } };
}

const registryAbi = parseAbi(['function childNode(bytes32 parent, bytes32 labelHash) view returns (bytes32)', 'function owner(bytes32 node) view returns (address)']);
const openAbi = parseAbi(['function makeCommitment(string label, address owner, bytes32 secret) view returns (bytes32)', 'function commit(bytes32 commitment)', 'function register(string label, address owner, bytes32 secret)']);
const ZERO = /^0x0{40}$/i;

/** The settings that make a deployment read every name at the root (names-root-core.ts in each app): the runtime and the
 *  vault take them as vars, the Home as NEXT_PUBLIC_ ones. All public: the root's gateway and naming contracts. */
export function namesRootVars(r: CommonsRoot, prefix = ''): Record<string, string> {
  if (!r.universalResolver) throw new Error('the federation publishes no naming.universalResolver — names cannot be read at the root');
  return { [`${prefix}NAMES_ROOT_RPC_URL`]: r.gateway, [`${prefix}NAMES_ROOT_CHAIN_ID`]: String(r.chainId), [`${prefix}NAMES_ROOT_REGISTRY`]: r.registry, [`${prefix}NAMES_ROOT_UNIVERSAL_RESOLVER`]: r.universalResolver };
}

/** Claim `<label>.estate` on AP Commons for `agent`. Idempotent: already the agent's is done; anyone else's stops. */
export async function claimCommonsEstateName(o: { label: string; agent: Address; fetchFn?: typeof fetch; log?: (l: string) => void; waitMs?: number; meanwhile?: () => Promise<void> }): Promise<{ name: string; node: Hex; claimed: boolean }> {
  const log = o.log ?? (() => {});
  const name = `${o.label}.estate`;
  const root = await commonsRoot(o.fetchFn);
  const chain = defineChain({ id: root.chainId, name: 'AP Commons', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [root.gateway] } } });
  const pub = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(root.gateway, { retryCount: 1 }) });
  const nodeOf = () => pub.readContract({ address: root.registry, abi: registryAbi, functionName: 'childNode', args: [root.estate.node, keccak256(toBytes(o.label))] });
  let node = await nodeOf();
  const owner = /^0x0{64}$/i.test(node) ? null : await pub.readContract({ address: root.registry, abi: registryAbi, functionName: 'owner', args: [node] });
  if (owner && !ZERO.test(owner)) {
    if (owner.toLowerCase() === o.agent.toLowerCase()) { await o.meanwhile?.(); return { name, node, claimed: false }; }
    throw new Error(`${name} on AP Commons is owned by ${owner}, not this estate's agent ${o.agent}`);
  }
  const dns = await exactDomainCheck(name, o.agent, o.fetchFn ?? fetch);
  if (dns.unknown) throw new Error(`DNS could not be asked whether ${name} is a registered internet domain; run the build again`);
  if (dns.registered && !dns.proven) throw new Error(`${name} is a registered internet domain: its holder adds _ens.${name} TXT "a=${o.agent}", or the estate takes another short name`);
  // Gas is free on AP Commons; the sender is a key made for this one claim and owns nothing after it.
  const wallet = createWalletClient({ chain, transport: http(root.gateway), account: privateKeyToAccount(generatePrivateKey()) });
  const secret = `0x${randomBytes(32).toString('hex')}` as Hex;
  const send = async (functionName: 'commit' | 'register', args: readonly unknown[]) => {
    const hash = await wallet.writeContract({ address: root.estate.subregistry, abi: openAbi, functionName, args: args as never, type: 'legacy', gasPrice: 0n });
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== 'success') throw new Error(`${functionName} for ${name} reverted (${hash})`);
  };
  const commitment = await pub.readContract({ address: root.estate.subregistry, abi: openAbi, functionName: 'makeCommitment', args: [o.label, o.agent, secret] });
  await send('commit', [commitment]);
  // MIN_COMMIT_AGE is 10 seconds of the chain's clock, counted from the commitment's block. That block was made before
  // its receipt was read here, so 11 seconds on this machine's clock from now is always enough. The wait is not spent
  // idle: whatever else the build has to do (`meanwhile`) is done inside it.
  const committed = Date.now(), age = o.waitMs ?? 11_000;
  log(`committed to ${name}; revealing after the minimum wait`);
  await o.meanwhile?.();
  await new Promise((r) => setTimeout(r, Math.max(0, age - (Date.now() - committed))));
  // AP Commons makes a block only when it has a transaction, so "ten seconds of the chain's clock" is not ten seconds
  // here: on 2026-12-31 a reveal 13 seconds after the commitment was refused. A refused reveal sends nothing (it fails
  // when its gas is estimated), so it is tried again every two seconds until the chain accepts it.
  for (let attempt = 0; ; attempt++) {
    try { await send('register', [o.label, o.agent, secret]); break; }
    catch (e) { if (attempt >= 12 || !/revert/i.test(String((e as Error).message))) throw e; await new Promise((r) => setTimeout(r, 2_000)); }
  }
  node = await nodeOf();
  if (/^0x0{64}$/i.test(node)) throw new Error(`${name} was registered but AP Commons does not list it yet; run the build again`);
  return { name, node, claimed: true };
}
