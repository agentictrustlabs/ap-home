// ONE PERSON'S AGENT, CHECKED AS A STRANGER WOULD (Ring 0 spec 469 §4): resolve its did:web with the stock resolver, then
// ask the chain whether the account it names says so. Public GETs and chain reads only, and none of this repository's own
// verifier: the digest is worked out here from the published statement. Which chain and which name registry to believe is
// the caller's own knowledge, never the document's.
//
//   pnpm exec tsx scripts/verify-agent-web.mts <host> --chain <id>=<rpc> --names <id>:<registry>=<rpc>
import { pathToFileURL } from 'node:url';
import { Resolver } from 'did-resolver';
import { getResolver } from 'web-did-resolver';
import { createPublicClient, hashTypedData, http, namehash, parseAbi, type Address, type Hex } from 'viem';
import { CHAIN_POLL_MS } from './lib/chain-poll.mts';

const ACCOUNT = parseAbi(['function isValidSignature(bytes32,bytes) view returns (bytes4)', 'function custodyEpoch() view returns (uint64)']);
const REGISTRY = parseAbi(['function owner(bytes32) view returns (address)', 'function recordState(bytes32) view returns (bool, uint64)']);
const u64 = (name: string) => ({ name, type: 'uint64' }), str = (name: string) => ({ name, type: 'string' });
const TYPES = { AgentWebBinding: [str('did'), str('canonicalAgentId'), str('agentName'), str('nameRegistry'), u64('nameEpoch'), str('keyRole'), { name: 'keyThumbprint', type: 'bytes32' },
  u64('custodyEpoch'), u64('sequence'), u64('notBefore'), u64('notAfter')] };

export interface Trusted { chainId: number; rpc: string; names: { chainId: number; registry: Address; rpc: string } }
/** Every problem found; empty when the DID, the account and the name all agree today. */
export async function checkAgentWeb(host: string, t: Trusted, now = Math.floor(Date.now() / 1000)): Promise<string[]> {
  const did = `did:web:${host}`, bad: string[] = [], hold = (ok: boolean, what: string) => { if (!ok) bad.push(what); };
  const { didDocument: doc, didResolutionMetadata: meta } = await new Resolver(getResolver()).resolve(did);
  if (!doc) return [`${did} does not resolve: ${meta.error ?? 'no document'}`];
  const service = (type: string) => doc.service?.find((s) => s.type === type)?.serviceEndpoint;
  const signed = service('SmartAccountBinding') as unknown as { binding: Record<string, string | number | null>; signature: Hex } | undefined;
  if (!signed?.binding) return ['the document carries no account binding'];
  const b = signed.binding, account = String(b.canonicalAgentId).split(':')[2] as Address, node = namehash(String(b.agentName));
  hold(doc.id === did && b.did === did, 'the document or the statement is about another DID');
  hold(b.canonicalAgentId === `eip155:${t.chainId}:${account}` && doc.alsoKnownAs?.join() === `did:pkh:${b.canonicalAgentId}`, 'the account is not the one the document names, or is on another chain');
  hold(b.nameRegistry === `eip155:${t.names.chainId}:${t.names.registry.toLowerCase()}`, 'the name is held in another registry');
  hold(Number(b.notBefore) <= now && now <= Number(b.notAfter), 'the statement is not in force');
  // A key would have to be named by the signed statement; this estate's statements name none.
  hold(b.keyRole === 'none' && b.keyThumbprint === null && !doc.verificationMethod && !doc.authentication, 'the document claims a key the account did not name');
  const chain = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(t.rpc) }), names = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(t.names.rpc) });
  const digest = hashTypedData({ domain: { name: 'AgenticPrimitivesAgentWebDid', version: '1', chainId: t.chainId, verifyingContract: account }, types: TYPES, primaryType: 'AgentWebBinding',
    message: { ...b, keyThumbprint: `0x${'0'.repeat(64)}` } as never });
  const [ids, answer, epoch, holder, [live, nameEpoch]] = await Promise.all([Promise.all([chain.getChainId(), names.getChainId()]),
    chain.readContract({ address: account, abi: ACCOUNT, functionName: 'isValidSignature', args: [digest, signed.signature] }).catch(() => '0x'),
    chain.readContract({ address: account, abi: ACCOUNT, functionName: 'custodyEpoch' }),
    names.readContract({ address: t.names.registry, abi: REGISTRY, functionName: 'owner', args: [node], blockTag: 'pending' }),
    names.readContract({ address: t.names.registry, abi: REGISTRY, functionName: 'recordState', args: [node], blockTag: 'pending' })]);
  hold(ids[0] === t.chainId && ids[1] === t.names.chainId, 'a chain gateway answers for another chain');
  hold(answer === '0x1626ba7e', 'the account does not accept the signature');
  hold(Number(epoch) === b.custodyEpoch, 'the account has changed its custody since');
  hold(live && holder.toLowerCase() === account && Number(nameEpoch) === b.nameEpoch, 'the account no longer holds the name it was published under');
  const card = await fetch(String(service('AgentCard')), { redirect: 'error' });
  hold(card.ok && typeof (await card.json() as { name?: unknown }).name === 'string', 'the agent card does not answer');
  return bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [host, ...rest] = process.argv.slice(2), of = (flag: string) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] ?? '' : '');
  const chain = /^(\d+)=(https?:\/\/.+)$/.exec(of('--chain')), names = /^(\d+):(0x[0-9a-fA-F]{40})=(https?:\/\/.+)$/.exec(of('--names'));
  if (!host || !chain || !names) { console.error('usage: verify-agent-web.mts <host> --chain <id>=<rpc> --names <id>:<registry>=<rpc>'); process.exit(2); }
  const bad = await checkAgentWeb(host, { chainId: Number(chain[1]), rpc: chain[2]!, names: { chainId: Number(names[1]), registry: names[2] as Address, rpc: names[3]! } });
  console.log(bad.length ? bad.map((x) => `✗ ${x}`).join('\n') : `✓ did:web:${host} and its account agree`);
  process.exit(bad.length ? 1 : 0);
}
